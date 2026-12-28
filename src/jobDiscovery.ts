import type { DatabaseSync } from "node:sqlite";
import { loadDiscoveryConfig, type DiscoveryConfig } from "./discoveryConfig.js";
import type { CompanyInput } from "./importCompanies.js";
import {
  buildJobSearchQueries,
  dedupeJobs,
  extractJobLead,
  isSpecificJobUrl,
  type JobLead,
  type ValidatedJob,
} from "./jobSearch.js";
import { isAggregatorHost } from "./ats.js";
import { hasCompleteDescription } from "./normalizeJob.js";
import {
  jobHasCompleteDescription,
  listJobs,
  markJobClosed,
  persistRetrievedJob,
  type StoredJob,
} from "./persistJobs.js";
import { retrieveJobPosting } from "./retrieveJob.js";
import {
  readSearchCache,
  recordSearchUsage,
  writeSearchCache,
  type SearchClient,
} from "./searchApi.js";
import type { SafeFetchOptions } from "./http.js";
import type { AshbyJob } from "./ashbyJobs.js";

export type JobDiscoveryOptions = SafeFetchOptions & {
  now?: Date;
  config?: DiscoveryConfig;
  fromCacheOnly?: boolean;
  refreshKnownJobs?: boolean;
};

export type JobDiscoveryReport = {
  queries: string[];
  requests: number;
  cachedHits: number;
  estimatedCostUsd: number;
  rawResults: number;
  extracted: number;
  retrieved: number;
  completeDescriptions: number;
  newJobs: number;
  updatedJobs: number;
  duplicateJobs: number;
  closedJobs: number;
  expiredOrInvalid: number;
  openJobs: StoredJob[];
  matchingJobs: StoredJob[];
  companiesStored: number;
  atsBoardsStored: number;
  ycConfirmed: number;
  ycUnconfirmed: number;
  ycUnknown: number;
  errors: string[];
};

export async function runJobDiscovery(
  db: DatabaseSync,
  ycCompanies: CompanyInput[],
  client: SearchClient | null,
  options: JobDiscoveryOptions = {},
): Promise<JobDiscoveryReport> {
  const now = options.now ?? new Date();
  const config = options.config ?? loadDiscoveryConfig();
  const queries = buildJobSearchQueries(config);
  const started = now.toISOString();
  const runId = startRun(db, started);
  const errors: string[] = [];
  let requests = 0;
  let cachedHits = 0;
  let estimatedCostUsd = 0;
  let rawResults = 0;
  const leads: JobLead[] = [];

  for (const query of queries) {
    const cached = readSearchCache(db, query, now);
    let results = cached;
    if (results) {
      cachedHits += 1;
      if (client) {
        recordSearchUsage(db, client.provider, query, true, 0, now);
      }
    } else if (options.fromCacheOnly || !client) {
      continue;
    } else if (requests >= config.searchBudget) {
      break;
    } else {
      try {
        results = await client.search(query);
        requests += 1;
        estimatedCostUsd += client.costPerRequestUsd;
        writeSearchCache(db, query, client.provider, results, now);
        recordSearchUsage(db, client.provider, query, false, client.costPerRequestUsd, now);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : `Search failed for ${query}`);
        continue;
      }
    }
    rawResults += results.length;
    for (const result of results) {
      const lead = extractJobLead(result, query);
      if (lead && isSpecificJobUrl(lead.url)) {
        leads.push(lead);
      }
    }
  }

  const uniqueLeads = dedupeLeads(leads);
  const ashbyBoards = new Map<string, AshbyJob[]>();
  let retrievedCount = 0;
  let newJobs = 0;
  let updatedJobs = 0;
  let closedJobs = 0;
  let expiredOrInvalid = 0;
  const seenCanonical = new Set<string>();

  for (const lead of uniqueLeads) {
    const retrieved = await retrieveJobPosting(lead, { ...options, ashbyBoards });
    retrievedCount += 1;
    if (retrieved.postingStatus !== "open" || retrieved.retrievalError) {
      expiredOrInvalid += 1;
      if (retrieved.postingStatus === "closed") {
        const existing = findJobByUrl(db, retrieved.canonicalUrl);
        if (existing && existing.postingStatus !== "closed") {
          markJobClosed(db, existing.id, now);
          closedJobs += 1;
        }
      }
      continue;
    }
    const persisted = persistRetrievedJob(db, retrieved, ycCompanies, {
      now,
      discoverySource: "job-search",
      allowedEmploymentTypes: config.employmentTypes,
    });
    seenCanonical.add(persisted.job.canonicalUrl);
    if (persisted.created) newJobs += 1;
    if (persisted.updated) updatedJobs += 1;
  }

  for (const job of listJobs(db)) {
    if (job.postingStatus === "open" && isBlockedStoredUrl(job.canonicalUrl)) {
      markJobClosed(db, job.id, now);
      closedJobs += 1;
    }
  }

  if (options.refreshKnownJobs !== false) {
    const refresh = await refreshKnownJobs(db, ycCompanies, seenCanonical, { ...options, now, ashbyBoards, config });
    closedJobs += refresh.closed;
    updatedJobs += refresh.updated;
    errors.push(...refresh.errors);
  }

  const openJobs = listJobs(db).filter((job) => job.postingStatus === "open");
  const matchingJobs = openJobs.filter(
    (job) => job.locationEligibility === "meets" && job.employmentEligibility === "meets",
  );
  const companiesStored = Number(
    (db.prepare("SELECT COUNT(*) AS count FROM companies WHERE source = 'discovered'").get() as { count: number }).count,
  );
  const atsBoardsStored = Number(
    (
      db
        .prepare("SELECT COUNT(*) AS count FROM career_sources WHERE board_id IS NOT NULL AND discovery_method = 'job-search'")
        .get() as { count: number }
    ).count,
  );

  const report: JobDiscoveryReport = {
    queries,
    requests,
    cachedHits,
    estimatedCostUsd,
    rawResults,
    extracted: uniqueLeads.length,
    retrieved: retrievedCount,
    completeDescriptions: openJobs.filter(jobHasCompleteDescription).length,
    newJobs,
    updatedJobs,
    duplicateJobs: leads.length - uniqueLeads.length,
    closedJobs,
    expiredOrInvalid,
    openJobs,
    matchingJobs,
    companiesStored,
    atsBoardsStored,
    ycConfirmed: openJobs.filter((job) => job.ycAffiliation === "confirmed").length,
    ycUnconfirmed: openJobs.filter((job) => job.ycAffiliation === "unconfirmed").length,
    ycUnknown: openJobs.filter((job) => job.ycAffiliation === "unknown").length,
    errors,
  };

  finishRun(db, runId, errors.length > 0 ? "completed_with_errors" : "completed", report);
  return report;
}

async function refreshKnownJobs(
  db: DatabaseSync,
  ycCompanies: CompanyInput[],
  seenCanonical: Set<string>,
  options: JobDiscoveryOptions & { now: Date; ashbyBoards: Map<string, AshbyJob[]>; config: DiscoveryConfig },
): Promise<{ closed: number; updated: number; errors: string[] }> {
  let closed = 0;
  let updated = 0;
  const errors: string[] = [];
  const known = listJobs(db).filter((job) => job.postingStatus === "open" && !seenCanonical.has(job.canonicalUrl));
  for (const job of known) {
    if (job.provider === "startup-jobs" || job.discoverySource === "startup-jobs") {
      continue;
    }
    try {
      const retrieved = await retrieveJobPosting(
        { companyName: job.companyName, title: job.title, url: job.applicationUrl || job.canonicalUrl },
        options,
      );
      if (retrieved.postingStatus === "closed") {
        markJobClosed(db, job.id, options.now);
        closed += 1;
        continue;
      }
      if (retrieved.postingStatus !== "open" || retrieved.retrievalError) {
        errors.push(`${job.canonicalUrl}: ${retrieved.retrievalError ?? "refresh failed"}`);
        continue;
      }
      const persisted = persistRetrievedJob(db, retrieved, ycCompanies, {
        now: options.now,
        discoverySource: job.discoverySource,
        allowedEmploymentTypes: options.config.employmentTypes,
      });
      if (persisted.updated) updated += 1;
    } catch (error) {
      errors.push(`${job.canonicalUrl}: ${error instanceof Error ? error.message : "refresh failed"}`);
    }
  }
  return { closed, updated, errors };
}

function dedupeLeads(leads: JobLead[]): JobLead[] {
  const asValidated: ValidatedJob[] = leads.map((lead) => ({
    ...lead,
    ycConfirmed: false,
    ycName: null,
    ycDomain: null,
    status: "valid",
    reason: null,
  }));
  return dedupeJobs(asValidated).unique;
}

function findJobByUrl(db: DatabaseSync, url: string): StoredJob | null {
  return listJobs(db).find((job) => job.canonicalUrl === url) ?? null;
}

function isBlockedStoredUrl(urlValue: string): boolean {
  if (isAggregatorHost(urlValue)) {
    return true;
  }
  try {
    const host = new URL(urlValue).hostname.toLowerCase().replace(/^www\./, "");
    return host === "thefreshdev.com" || host.endsWith(".thefreshdev.com");
  } catch {
    return false;
  }
}

function startRun(db: DatabaseSync, startedAt: string): number {
  const result = db
    .prepare("INSERT INTO runs (stage, started_at, status) VALUES (?, ?, ?)")
    .run("job-discovery", startedAt, "running");
  return Number(result.lastInsertRowid);
}

function finishRun(db: DatabaseSync, runId: number, status: string, report: JobDiscoveryReport): void {
  db.prepare("UPDATE runs SET finished_at = ?, status = ?, counts_json = ?, errors_json = ? WHERE id = ?").run(
    new Date().toISOString(),
    status,
    JSON.stringify({
      requests: report.requests,
      cachedHits: report.cachedHits,
      estimatedCostUsd: report.estimatedCostUsd,
      newJobs: report.newJobs,
      updatedJobs: report.updatedJobs,
      closedJobs: report.closedJobs,
      openJobs: report.openJobs.length,
    }),
    JSON.stringify(report.errors),
    runId,
  );
}

export function describeJob(job: StoredJob): string {
  const salary = job.salaryText ?? (job.salaryMin != null || job.salaryMax != null
    ? `${job.salaryCurrency ?? "USD"} ${job.salaryMin ?? "?"}-${job.salaryMax ?? "?"}`
    : "salary unknown");
  return [
    job.companyName,
    job.title,
    job.location ?? "location unknown",
    job.employmentType,
    job.remoteEligibility,
    salary,
    `YC ${job.ycAffiliation}`,
    job.companyStage ? `stage ${job.companyStage}` : "stage unknown",
    job.sourceName ?? job.discoverySource,
    job.verificationStatus ?? "unverified",
    job.hiringContact ?? "hiring contact unknown",
    job.applicationUrl,
  ].join(" | ");
}

export function completeDescriptionCount(jobs: StoredJob[]): number {
  return jobs.filter((job) => hasCompleteDescription(job.description)).length;
}
