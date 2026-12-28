import type { DatabaseSync } from "node:sqlite";
import { canonicalDomain } from "./canonicalDomain.js";
import { rowId } from "./db.js";
import type { CompanyInput } from "./importCompanies.js";
import { matchYcCompany } from "./jobSearch.js";
import {
  hasCompleteDescription,
  normalizeJobFields,
  type EligibilityFlag,
  type EmploymentType,
  type PostingStatus,
  type RemoteEligibility,
  type YcAffiliation,
} from "./normalizeJob.js";
import type { RetrievedJob } from "./retrieveJob.js";

const SHARED_ATS_HOSTS = new Set([
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "dover.com",
  "workable.com",
  "rippling.com",
  "startup.jobs",
  "ycombinator.com",
  "algolia.com",
]);

export type StoredJob = {
  id: number;
  companyId: number | null;
  companyName: string;
  provider: string | null;
  boardId: string | null;
  externalId: string | null;
  canonicalUrl: string;
  applicationUrl: string;
  sourceUrl: string;
  title: string;
  description: string | null;
  location: string | null;
  remoteEligibility: RemoteEligibility;
  employmentType: EmploymentType;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  salaryInterval: string | null;
  salaryText: string | null;
  ycAffiliation: YcAffiliation;
  ycName: string | null;
  ycBatch: string | null;
  postingStatus: PostingStatus;
  locationEligibility: EligibilityFlag;
  employmentEligibility: EligibilityFlag;
  discoverySource: string;
  sourceName: string | null;
  attribution: string | null;
  companyStage: string | null;
  companySize: string | null;
  hiringContact: string | null;
  founderContact: string | null;
  applicationInstructions: string | null;
  verificationStatus: string | null;
  contentHash: string;
  firstSeen: string;
  lastSeen: string;
  lastChecked: string;
};

export type PersistResult = {
  job: StoredJob;
  created: boolean;
  updated: boolean;
};

export function classifyYcAffiliation(
  job: { companyName: string; url: string; description?: string | null },
  ycCompanies: CompanyInput[],
): { affiliation: YcAffiliation; ycName: string | null; ycBatch: string | null; ycCompany: CompanyInput | null } {
  const match = matchYcCompany(
    {
      companyName: job.companyName,
      title: "",
      url: job.url,
      location: null,
      sourceQuery: "",
    },
    ycCompanies,
  );
  if (match.ycConfirmed) {
    const company = ycCompanies.find((item) => item.name === match.ycName) ?? null;
    return {
      affiliation: "confirmed",
      ycName: match.ycName,
      ycBatch: company?.ycBatch ?? null,
      ycCompany: company,
    };
  }
  if (/\b(y combinator|yc[- ]backed|backed by yc)\b/i.test(job.description ?? "")) {
    return { affiliation: "unconfirmed", ycName: null, ycBatch: null, ycCompany: null };
  }
  return { affiliation: "unknown", ycName: null, ycBatch: null, ycCompany: null };
}

export function persistRetrievedJob(
  db: DatabaseSync,
  retrieved: RetrievedJob,
  ycCompanies: CompanyInput[],
  options: {
    now?: Date;
    discoverySource?: string;
    allowedEmploymentTypes?: Array<"full-time" | "contract" | "internship">;
  } = {},
): PersistResult {
  const now = (options.now ?? new Date()).toISOString();
  const fields = normalizeJobFields({
    title: retrieved.title,
    description: retrieved.description,
    location: retrieved.location,
    workplaceType: retrieved.workplaceType,
    employmentType: retrieved.employmentType,
    salary: {
      min: retrieved.salaryMin,
      max: retrieved.salaryMax,
      currency: retrieved.salaryCurrency,
      interval: retrieved.salaryInterval,
      text: retrieved.salaryText,
    },
    allowedEmploymentTypes: options.allowedEmploymentTypes,
  });
  const yc = classifyYcAffiliation(
    {
      companyName: retrieved.companyName,
      url:
        retrieved.provider === "hacker-news"
          ? retrieved.companyWebsite?.trim() || ""
          : retrieved.companyWebsite?.trim() || retrieved.canonicalUrl,
      description: fields.description,
    },
    ycCompanies,
  );
  const companyId = upsertDiscoveredCompany(db, retrieved, yc.ycCompany, now);
  storeCareerSource(db, companyId, retrieved, now);

  const existing = findExistingJob(db, retrieved);
  if (existing) {
    const changed = existing.contentHash !== fields.contentHash || existing.postingStatus !== retrieved.postingStatus;
    db.prepare(
      `UPDATE jobs SET
         company_id = ?, company_name = ?, provider = ?, board_id = ?, external_id = ?,
         canonical_url = ?, application_url = ?, source_url = ?, title = ?, description = ?,
         location = ?, remote_eligibility = ?, employment_type = ?, salary_min = ?, salary_max = ?,
         salary_currency = ?, salary_interval = ?, salary_text = ?, yc_affiliation = ?, yc_name = ?,
         yc_batch = ?, posting_status = ?, location_eligibility = ?, employment_eligibility = ?,
         discovery_source = ?, source_name = ?, attribution = ?, company_stage = ?, company_size = ?,
         hiring_contact = ?, founder_contact = ?, application_instructions = ?, verification_status = ?,
         content_hash = ?, last_seen = ?, last_checked = ?
       WHERE id = ?`,
    ).run(
      companyId,
      retrieved.companyName,
      retrieved.provider,
      retrieved.boardId,
      retrieved.externalId,
      retrieved.canonicalUrl,
      retrieved.applicationUrl,
      retrieved.sourceUrl,
      fields.title,
      fields.description,
      fields.location,
      fields.remoteEligibility,
      fields.employmentType,
      fields.salary.min,
      fields.salary.max,
      fields.salary.currency,
      fields.salary.interval,
      fields.salary.text,
      yc.affiliation,
      yc.ycName,
      yc.ycBatch,
      retrieved.postingStatus,
      fields.locationEligibility,
      fields.employmentEligibility,
      options.discoverySource ?? existing.discoverySource,
      retrieved.sourceName ?? existing.sourceName,
      retrieved.attribution ?? existing.attribution,
      retrieved.companyStage ?? existing.companyStage,
      retrieved.companySize ?? existing.companySize,
      retrieved.hiringContact ?? existing.hiringContact,
      retrieved.founderContact ?? existing.founderContact,
      retrieved.applicationInstructions ?? existing.applicationInstructions,
      retrieved.verificationStatus ?? existing.verificationStatus,
      fields.contentHash,
      now,
      now,
      existing.id,
    );
    return { job: getJob(db, existing.id), created: false, updated: changed };
  }

  const result = db
    .prepare(
      `INSERT INTO jobs (
         company_id, company_name, provider, board_id, external_id, canonical_url, application_url,
         source_url, title, description, location, remote_eligibility, employment_type, salary_min,
         salary_max, salary_currency, salary_interval, salary_text, yc_affiliation, yc_name, yc_batch,
         posting_status, location_eligibility, employment_eligibility, discovery_source, source_name,
         attribution, company_stage, company_size, hiring_contact, founder_contact, application_instructions,
         verification_status, content_hash, first_seen, last_seen, last_checked
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      companyId,
      retrieved.companyName,
      retrieved.provider,
      retrieved.boardId,
      retrieved.externalId,
      retrieved.canonicalUrl,
      retrieved.applicationUrl,
      retrieved.sourceUrl,
      fields.title,
      fields.description,
      fields.location,
      fields.remoteEligibility,
      fields.employmentType,
      fields.salary.min,
      fields.salary.max,
      fields.salary.currency,
      fields.salary.interval,
      fields.salary.text,
      yc.affiliation,
      yc.ycName,
      yc.ycBatch,
      retrieved.postingStatus,
      fields.locationEligibility,
      fields.employmentEligibility,
      options.discoverySource ?? "job-search",
      retrieved.sourceName ?? null,
      retrieved.attribution ?? null,
      retrieved.companyStage ?? null,
      retrieved.companySize ?? null,
      retrieved.hiringContact ?? null,
      retrieved.founderContact ?? null,
      retrieved.applicationInstructions ?? null,
      retrieved.verificationStatus ?? null,
      fields.contentHash,
      now,
      now,
      now,
    );

  return { job: getJob(db, Number(result.lastInsertRowid)), created: true, updated: false };
}

export function renormalizeStoredJobs(
  db: DatabaseSync,
  allowedEmploymentTypes: Array<"full-time" | "contract" | "internship"> = ["full-time", "contract", "internship"],
): number {
  let updated = 0;
  for (const job of listJobs(db)) {
    const fields = normalizeJobFields({
      title: job.title,
      description: job.description,
      location: job.location,
      workplaceType: job.remoteEligibility,
      employmentType: job.employmentType,
      salary: {
        min: job.salaryMin,
        max: job.salaryMax,
        currency: job.salaryCurrency,
        interval: job.salaryInterval,
        text: job.salaryText,
      },
      allowedEmploymentTypes,
    });
    if (
      fields.locationEligibility !== job.locationEligibility ||
      fields.employmentEligibility !== job.employmentEligibility ||
      fields.remoteEligibility !== job.remoteEligibility
    ) {
      db.prepare(
        `UPDATE jobs SET remote_eligibility = ?, location_eligibility = ?, employment_eligibility = ? WHERE id = ?`,
      ).run(fields.remoteEligibility, fields.locationEligibility, fields.employmentEligibility, job.id);
      updated += 1;
    }
  }
  return updated;
}

export function markJobClosed(db: DatabaseSync, jobId: number, now = new Date()): void {
  db.prepare("UPDATE jobs SET posting_status = ?, last_checked = ? WHERE id = ?").run(
    "closed",
    now.toISOString(),
    jobId,
  );
}

export function listJobs(db: DatabaseSync): StoredJob[] {
  const rows = db.prepare("SELECT * FROM jobs ORDER BY company_name, title").all() as Array<Record<string, unknown>>;
  return rows.map(mapJob);
}

export function listOpenJobs(db: DatabaseSync): StoredJob[] {
  return listJobs(db).filter((job) => job.postingStatus === "open");
}

export function jobHasCompleteDescription(job: StoredJob): boolean {
  return hasCompleteDescription(job.description);
}

function findExistingJob(db: DatabaseSync, retrieved: RetrievedJob): StoredJob | null {
  if (retrieved.provider && retrieved.boardId && retrieved.externalId) {
    const byProvider = db
      .prepare("SELECT * FROM jobs WHERE provider = ? AND board_id = ? AND external_id = ?")
      .get(retrieved.provider, retrieved.boardId, retrieved.externalId) as Record<string, unknown> | undefined;
    if (byProvider) {
      return mapJob(byProvider);
    }
  }
  const byUrl = db.prepare("SELECT * FROM jobs WHERE canonical_url = ?").get(retrieved.canonicalUrl) as
    | Record<string, unknown>
    | undefined;
  return byUrl ? mapJob(byUrl) : null;
}

function upsertDiscoveredCompany(
  db: DatabaseSync,
  retrieved: RetrievedJob,
  ycCompany: CompanyInput | null,
  now: string,
): number {
  if (ycCompany) {
    const existing = db
      .prepare("SELECT id FROM companies WHERE source = ? AND source_id = ?")
      .get("yc-oss", ycCompany.sourceId) as { id: number } | undefined;
    if (existing) {
      return existing.id;
    }
  }

  const website = officialWebsite(retrieved);
  const domain = website ? canonicalDomain(website) : null;
  if (domain) {
    const byDomain = db.prepare("SELECT id FROM companies WHERE canonical_domain = ?").get(domain) as
      | { id: number }
      | undefined;
    if (byDomain) {
      db.prepare("UPDATE companies SET name = ?, last_seen = ? WHERE id = ?").run(retrieved.companyName, now, byDomain.id);
      return byDomain.id;
    }
  }

  const source = retrieved.provider === "startup-jobs" ? "startup-jobs" : "discovered";
  const sourceId = retrieved.provider && retrieved.boardId
    ? `${retrieved.provider}:${retrieved.boardId}`
    : retrieved.canonicalUrl;
  const existing = db
    .prepare("SELECT id FROM companies WHERE source = ? AND source_id = ?")
    .get(source, sourceId) as { id: number } | undefined;
  if (existing) {
    db.prepare("UPDATE companies SET name = ?, last_seen = ? WHERE id = ?").run(retrieved.companyName, now, existing.id);
    return existing.id;
  }

  const result = db
    .prepare(
      `INSERT INTO companies (
         source, source_id, name, website, canonical_domain, yc_batch, industry, team_size, company_stage, location, hiring_hint, last_seen
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      source,
      sourceId,
      retrieved.companyName,
      website,
      domain,
      ycCompany?.ycBatch ?? null,
      null,
      null,
      retrieved.companyStage ?? null,
      null,
      null,
      now,
    );
  return Number(result.lastInsertRowid);
}

function storeCareerSource(db: DatabaseSync, companyId: number, retrieved: RetrievedJob, now: string): void {
  if (!retrieved.careersUrl && !retrieved.boardId) {
    return;
  }
  const existing = db.prepare("SELECT id FROM career_sources WHERE company_id = ?").get(companyId) as
    | { id: number }
    | undefined;
  if (existing) {
    db.prepare(
      `UPDATE career_sources
       SET careers_url = COALESCE(?, careers_url), provider = COALESCE(?, provider), board_id = COALESCE(?, board_id),
           discovery_status = ?, last_checked = ?, discovery_method = ?
       WHERE company_id = ?`,
    ).run(
      retrieved.careersUrl,
      retrieved.provider,
      retrieved.boardId,
      "resolved",
      now,
      "job-search",
      companyId,
    );
    return;
  }
  db.prepare(
    `INSERT INTO career_sources (
       company_id, careers_url, provider, board_id, discovery_status, last_checked, error, discovery_method
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(companyId, retrieved.careersUrl, retrieved.provider, retrieved.boardId, "resolved", now, null, "job-search");
}

function officialWebsite(retrieved: RetrievedJob): string | null {
  const candidate = retrieved.companyWebsite?.trim() || retrieved.sourceUrl;
  try {
    const host = canonicalDomain(candidate);
    if (!host || [...SHARED_ATS_HOSTS].some((item) => host === item || host.endsWith(`.${item}`))) {
      return null;
    }
    return new URL(candidate).origin;
  } catch {
    return null;
  }
}

function getJob(db: DatabaseSync, id: number): StoredJob {
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown>;
  return mapJob(row);
}

function mapJob(row: Record<string, unknown>): StoredJob {
  return {
    id: rowId(row.id as number, "Job id is invalid."),
    companyId: row.company_id == null ? null : Number(row.company_id),
    companyName: String(row.company_name),
    provider: row.provider == null ? null : String(row.provider),
    boardId: row.board_id == null ? null : String(row.board_id),
    externalId: row.external_id == null ? null : String(row.external_id),
    canonicalUrl: String(row.canonical_url),
    applicationUrl: String(row.application_url),
    sourceUrl: String(row.source_url),
    title: String(row.title),
    description: row.description == null ? null : String(row.description),
    location: row.location == null ? null : String(row.location),
    remoteEligibility: String(row.remote_eligibility) as RemoteEligibility,
    employmentType: String(row.employment_type) as EmploymentType,
    salaryMin: row.salary_min == null ? null : Number(row.salary_min),
    salaryMax: row.salary_max == null ? null : Number(row.salary_max),
    salaryCurrency: row.salary_currency == null ? null : String(row.salary_currency),
    salaryInterval: row.salary_interval == null ? null : String(row.salary_interval),
    salaryText: row.salary_text == null ? null : String(row.salary_text),
    ycAffiliation: String(row.yc_affiliation) as YcAffiliation,
    ycName: row.yc_name == null ? null : String(row.yc_name),
    ycBatch: row.yc_batch == null ? null : String(row.yc_batch),
    postingStatus: String(row.posting_status) as PostingStatus,
    locationEligibility: String(row.location_eligibility) as EligibilityFlag,
    employmentEligibility: String(row.employment_eligibility) as EligibilityFlag,
    discoverySource: String(row.discovery_source),
    sourceName: row.source_name == null ? null : String(row.source_name),
    attribution: row.attribution == null ? null : String(row.attribution),
    companyStage: row.company_stage == null ? null : String(row.company_stage),
    companySize: row.company_size == null ? null : String(row.company_size),
    hiringContact: row.hiring_contact == null ? null : String(row.hiring_contact),
    founderContact: row.founder_contact == null ? null : String(row.founder_contact),
    applicationInstructions: row.application_instructions == null ? null : String(row.application_instructions),
    verificationStatus: row.verification_status == null ? null : String(row.verification_status),
    contentHash: String(row.content_hash),
    firstSeen: String(row.first_seen),
    lastSeen: String(row.last_seen),
    lastChecked: String(row.last_checked),
  };
}
