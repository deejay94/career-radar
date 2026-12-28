import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import { canonicalDomain } from "./canonicalDomain.js";
import { extractWebsiteFromComment, fetchWhoIsHiringJobs, HnSearchError, type HnFetcher } from "./hnJobs.js";
import {
  defaultRadarDatabasePath,
  openRadarDatabase,
  RadarDatabaseError,
  rowId,
} from "./radarDb.js";
import { recordSourceCheck } from "./sourceRegistry.js";

const catalogPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "startups.example.json",
);

const nonEmptyString = z.string().min(1);
const optionalText = nonEmptyString.nullable().optional();

export const fitCategories = ["strong", "potential", "low", "insufficient_evidence"] as const;
export const reviewStatuses = ["new", "shortlisted", "dismissed"] as const;

const evidenceInputSchema = z.strictObject({
  sourceUrl: nonEmptyString,
  observedAt: nonEmptyString,
  claim: nonEmptyString,
  sourceType: nonEmptyString,
  fixture: z.boolean(),
});

const companyInputSchema = z.strictObject({
  name: nonEmptyString,
  website: optionalText,
  domain: optionalText,
  description: optionalText,
  industry: optionalText,
  stage: optionalText,
  employeeRange: optionalText,
  fundingAmount: optionalText,
  fundingDate: optionalText,
  careersUrl: optionalText,
  source: optionalText,
  fixture: z.boolean().optional(),
  provider: optionalText,
  externalId: optionalText,
});

export const searchStartupsQuerySchema = z.strictObject({
  query: nonEmptyString.optional(),
  industry: nonEmptyString.optional(),
  stage: nonEmptyString.optional(),
  source: z.enum(["catalog", "hackernews"]).optional(),
  limit: z.number().int().positive().max(20),
});

export const saveCompanyInputSchema = z.strictObject({
  company: companyInputSchema,
  evidence: z.array(evidenceInputSchema).min(1),
  fitCategory: z.enum(fitCategories),
  fitRationale: nonEmptyString,
  unknowns: nonEmptyString,
});

export const getCompanyInputSchema = z.strictObject({
  id: z.number().int().positive(),
});

const catalogCompanySchema = z.strictObject({
  catalogKey: nonEmptyString,
  name: nonEmptyString,
  website: nonEmptyString,
  description: nonEmptyString,
  industry: nonEmptyString,
  stage: nonEmptyString.nullable(),
  employeeRange: nonEmptyString.nullable(),
  fundingAmount: nonEmptyString.nullable(),
  fundingDate: nonEmptyString.nullable(),
  careersUrl: nonEmptyString.nullable(),
  sourceUrl: nonEmptyString,
  observedAt: nonEmptyString,
  claim: nonEmptyString,
  sourceType: nonEmptyString,
});

const catalogSchema = z.strictObject({
  label: nonEmptyString,
  fixture: z.literal(true),
  companies: z.array(catalogCompanySchema).min(1),
});

export type SearchStartupsQuery = z.infer<typeof searchStartupsQuerySchema>;
export type SaveCompanyInput = z.infer<typeof saveCompanyInputSchema>;
export type FitCategory = (typeof fitCategories)[number];

export type CompanyEvidence = {
  id?: number;
  sourceUrl: string;
  observedAt: string;
  claim: string;
  sourceType: string;
  fixture: boolean;
};

export type StartupRecord = {
  id: number | null;
  catalogKey: string | null;
  canonicalDomain: string;
  name: string;
  website: string | null;
  description: string | null;
  industry: string | null;
  stage: string | null;
  employeeRange: string | null;
  fundingAmount: string | null;
  fundingDate: string | null;
  careersUrl: string | null;
  fitCategory: FitCategory | null;
  fitRationale: string | null;
  unknowns: string | null;
  reviewStatus: (typeof reviewStatuses)[number] | null;
  leadType: "networking" | "job";
  source: string | null;
  fixture: boolean;
  lastCheckedAt: string | null;
  evidence: CompanyEvidence[];
};

export type SaveCompanyResult = {
  id: number;
  status: "saved" | "already_saved";
  canonicalDomain: string;
};

export class CompanyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompanyError";
  }
}

function formatPath(path: PropertyKey[]): string {
  if (path.length === 0) {
    return "value";
  }
  return path.map((segment) => String(segment)).join(".");
}

function describeIssue(issue: z.ZodIssue, label: string): string {
  const path = formatPath(issue.path);
  switch (issue.code) {
    case "invalid_type":
      return `${label} is invalid at ${path}: expected ${issue.expected}.`;
    case "unrecognized_keys":
      return `${label} is invalid at ${path}: unexpected field ${issue.keys.join(", ")}.`;
    case "invalid_value":
      return `${label} is invalid at ${path}: expected ${issue.values.join(" or ")}.`;
    case "too_small":
      if (issue.origin === "array") {
        return `${label} is invalid at ${path}: expected at least one entry.`;
      }
      if (issue.origin === "number" || issue.origin === "int") {
        return `${label} is invalid at ${path}: expected a positive integer.`;
      }
      return `${label} is invalid at ${path}: expected a non-empty value.`;
    case "too_big":
      return `${label} is invalid at ${path}: expected a smaller value.`;
    default:
      return `${label} is invalid at ${path}.`;
  }
}

function invalidMessage(issues: z.ZodIssue[], label: string, fallback: string): string {
  if (issues.length === 0) {
    return fallback;
  }
  return issues.map((issue) => describeIssue(issue, label)).join("\n");
}

function emptyToNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readCatalog(path = catalogPath) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new CompanyError(`Startup catalog file is missing (${basename(path)}).`);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text) as unknown;
  } catch {
    throw new CompanyError(`Startup catalog file is not valid JSON (${basename(path)}).`);
  }
  const parsed = catalogSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new CompanyError(
      invalidMessage(parsed.error.issues, "Startup catalog", "Startup catalog is invalid."),
    );
  }
  return parsed.data;
}

function matchesQuery(record: StartupRecord, query: SearchStartupsQuery): boolean {
  if (query.industry && (record.industry ?? "").toLowerCase() !== query.industry.toLowerCase()) {
    return false;
  }
  if (query.stage && (record.stage ?? "").toLowerCase() !== query.stage.toLowerCase()) {
    return false;
  }
  if (!query.query) {
    return true;
  }
  const haystack = [record.name, record.description, record.industry, record.canonicalDomain]
    .filter((value): value is string => Boolean(value))
    .join(" ")
    .toLowerCase();
  return haystack.includes(query.query.toLowerCase());
}

type CompanyRow = {
  id: number;
  canonical_domain: string;
  name: string;
  website: string | null;
  description: string | null;
  industry: string | null;
  stage: string | null;
  employee_range: string | null;
  funding_amount: string | null;
  funding_date: string | null;
  careers_url: string | null;
  fit_category: string | null;
  fit_rationale: string | null;
  unknowns: string | null;
  review_status: string;
  lead_type: string;
  source: string | null;
  fixture: number;
  last_checked_at: string | null;
};

type EvidenceRow = {
  id: number;
  company_id: number;
  source_url: string;
  observed_at: string;
  claim: string;
  source_type: string;
  fixture: number;
};

function loadEvidence(db: DatabaseSync, companyId: number): CompanyEvidence[] {
  const rows = db
    .prepare(
      `SELECT id, company_id, source_url, observed_at, claim, source_type, fixture
       FROM evidence WHERE company_id = ? ORDER BY id`,
    )
    .all(companyId) as EvidenceRow[];
  return rows.map((row) => ({
    id: row.id,
    sourceUrl: row.source_url,
    observedAt: row.observed_at,
    claim: row.claim,
    sourceType: row.source_type,
    fixture: row.fixture === 1,
  }));
}

function toPersistedRecord(db: DatabaseSync, row: CompanyRow): StartupRecord {
  return {
    id: row.id,
    catalogKey: null,
    canonicalDomain: row.canonical_domain,
    name: row.name,
    website: row.website,
    description: row.description,
    industry: row.industry,
    stage: row.stage,
    employeeRange: row.employee_range,
    fundingAmount: row.funding_amount,
    fundingDate: row.funding_date,
    careersUrl: row.careers_url,
    fitCategory: (fitCategories as readonly string[]).includes(row.fit_category ?? "")
      ? (row.fit_category as FitCategory)
      : null,
    fitRationale: row.fit_rationale,
    unknowns: row.unknowns,
    reviewStatus: (reviewStatuses as readonly string[]).includes(row.review_status)
      ? (row.review_status as (typeof reviewStatuses)[number])
      : "new",
    leadType: row.lead_type === "job" ? "job" : "networking",
    source: row.source,
    fixture: row.fixture === 1,
    lastCheckedAt: row.last_checked_at,
    evidence: loadEvidence(db, row.id),
  };
}

function catalogToRecord(
  company: z.infer<typeof catalogCompanySchema>,
  persisted: StartupRecord | undefined,
): StartupRecord {
  const domain = canonicalDomain(company.website);
  if (!domain) {
    throw new CompanyError(`Startup catalog company ${company.catalogKey} has an invalid website.`);
  }
  if (persisted) {
    return { ...persisted, catalogKey: company.catalogKey };
  }
  return {
    id: null,
    catalogKey: company.catalogKey,
    canonicalDomain: domain,
    name: company.name,
    website: company.website,
    description: company.description,
    industry: company.industry,
    stage: company.stage,
    employeeRange: company.employeeRange,
    fundingAmount: company.fundingAmount,
    fundingDate: company.fundingDate,
    careersUrl: company.careersUrl,
    fitCategory: null,
    fitRationale: null,
    unknowns: null,
    reviewStatus: null,
    leadType: "networking",
    source: "fixture_catalog",
    fixture: true,
    lastCheckedAt: null,
    evidence: [
      {
        sourceUrl: company.sourceUrl,
        observedAt: company.observedAt,
        claim: company.claim,
        sourceType: company.sourceType,
        fixture: true,
      },
    ],
  };
}

function listPersisted(db: DatabaseSync): StartupRecord[] {
  const rows = db
    .prepare(
      `SELECT id, canonical_domain, name, website, description, industry, stage, employee_range,
              funding_amount, funding_date, careers_url, fit_category, fit_rationale, unknowns,
              review_status, lead_type, source, fixture, last_checked_at
       FROM companies ORDER BY id`,
    )
    .all() as CompanyRow[];
  return rows.map((row) => toPersistedRecord(db, row));
}

export function searchStartups(
  query: SearchStartupsQuery,
  databasePath = defaultRadarDatabasePath,
  catalogFile = catalogPath,
): { source: string; fixture: boolean; results: StartupRecord[] } {
  const parsed = searchStartupsQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new CompanyError(
      invalidMessage(parsed.error.issues, "Startup search", "Startup search is invalid."),
    );
  }

  const catalog = readCatalog(catalogFile);
  const db = openRadarDatabase(databasePath);
  try {
    const persisted = listPersisted(db);
    const byDomain = new Map(persisted.map((record) => [record.canonicalDomain, record]));
    const seen = new Set<string>();
    const results: StartupRecord[] = [];

    for (const company of catalog.companies) {
      const domain = canonicalDomain(company.website);
      if (!domain || seen.has(domain)) {
        continue;
      }
      const record = catalogToRecord(company, byDomain.get(domain));
      if (!matchesQuery(record, parsed.data)) {
        continue;
      }
      seen.add(domain);
      results.push(record);
      if (results.length >= parsed.data.limit) {
        return { source: catalog.label, fixture: true, results };
      }
    }

    for (const record of persisted) {
      if (seen.has(record.canonicalDomain) || !matchesQuery(record, parsed.data)) {
        continue;
      }
      seen.add(record.canonicalDomain);
      results.push(record);
      if (results.length >= parsed.data.limit) {
        break;
      }
    }

    return { source: catalog.label, fixture: true, results };
  } finally {
    db.close();
  }
}

function namesMatch(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export async function searchLiveStartups(
  query: SearchStartupsQuery,
  databasePath = defaultRadarDatabasePath,
  catalogFile = catalogPath,
  hnFetcher: HnFetcher = fetch,
  now = new Date(),
): Promise<{
  source: string;
  fixture: boolean;
  results: StartupRecord[];
  checkedSources: string[];
  errors: string[];
}> {
  const parsed = searchStartupsQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new CompanyError(
      invalidMessage(parsed.error.issues, "Startup search", "Startup search is invalid."),
    );
  }

  if (parsed.data.source === "catalog") {
    const catalog = searchStartups(parsed.data, databasePath, catalogFile);
    return { ...catalog, checkedSources: ["fixture_catalog"], errors: [] };
  }

  recordSourceCheck("yc", "restricted", "YC terms prohibit scraping and data mining.", databasePath, now);

  const results: StartupRecord[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  const checkedSources = ["yc", "hackernews", "fixture_catalog"];

  const remember = (record: StartupRecord) => {
    const keys = [record.canonicalDomain, record.name.trim().toLowerCase()];
    if (keys.some((key) => seen.has(key))) {
      return false;
    }
    for (const key of keys) {
      seen.add(key);
    }
    results.push(record);
    return true;
  };

  const persistedDb = openRadarDatabase(databasePath);
  try {
    for (const record of listPersisted(persistedDb)) {
      if (!matchesQuery(record, parsed.data)) {
        continue;
      }
      remember(record);
      if (results.length >= parsed.data.limit) {
        return {
          source: "hackernews",
          fixture: results.every((item) => item.fixture),
          results,
          checkedSources: ["yc", "persisted"],
          errors,
        };
      }
    }
  } finally {
    persistedDb.close();
  }

  try {
    const listings = await fetchWhoIsHiringJobs(hnFetcher);
    recordSourceCheck(
      "hackernews",
      listings.length === 0 ? "empty" : "ok",
      null,
      databasePath,
      now,
    );
    const db = openRadarDatabase(databasePath);
    try {
      const persisted = listPersisted(db);
      for (const listing of listings) {
        if (results.length >= parsed.data.limit) {
          break;
        }
        const website = listing.excerpt ? extractWebsiteFromComment(listing.excerpt) : null;
        const domain = website ? canonicalDomain(website) : null;
        const existing = persisted.find(
          (record) =>
            namesMatch(record.name, listing.company) ||
            (domain !== null && record.canonicalDomain === domain),
        );
        if (existing) {
          db.prepare("UPDATE companies SET last_checked_at = ? WHERE id = ?").run(
            now.toISOString(),
            existing.id,
          );
          remember({ ...existing, lastCheckedAt: now.toISOString() });
          continue;
        }

        const record: StartupRecord = {
          id: null,
          catalogKey: null,
          canonicalDomain: domain ?? `${slugName(listing.company)}-${listing.key.replaceAll(":", "-")}.unresolved.invalid`,
          name: listing.company,
          website,
          description: listing.excerpt ?? listing.title,
          industry: null,
          stage: null,
          employeeRange: null,
          fundingAmount: null,
          fundingDate: null,
          careersUrl: null,
          fitCategory: null,
          fitRationale: null,
          unknowns: "Stage, size, and funding are not listed on the Hacker News post.",
          reviewStatus: null,
          leadType: "networking",
          source: "hackernews",
          fixture: false,
          lastCheckedAt: now.toISOString(),
          evidence: [
            {
              sourceUrl: listing.postingUrl,
              observedAt: listing.postedAt,
              claim: listing.excerpt ?? `${listing.company} posted ${listing.title} on Hacker News.`,
              sourceType: "hackernews",
              fixture: false,
            },
          ],
        };
        if (!matchesQuery(record, parsed.data)) {
          continue;
        }
        remember(record);
      }
    } finally {
      db.close();
    }
  } catch (error) {
    const message = error instanceof HnSearchError ? error.message : "Hacker News request failed.";
    recordSourceCheck("hackernews", "error", message, databasePath, now);
    errors.push(message);
  }

  if (results.length < parsed.data.limit) {
    const catalog = searchStartups({ ...parsed.data, limit: 20 }, databasePath, catalogFile);
    for (const record of catalog.results) {
      remember(record);
      if (results.length >= parsed.data.limit) {
        break;
      }
    }
  }

  return {
    source: "hackernews",
    fixture: results.length > 0 && results.every((item) => item.fixture),
    results: results.slice(0, parsed.data.limit),
    checkedSources,
    errors,
  };
}

export function getCompany(
  id: number,
  databasePath = defaultRadarDatabasePath,
): StartupRecord {
  const parsed = getCompanyInputSchema.safeParse({ id });
  if (!parsed.success) {
    throw new CompanyError(
      invalidMessage(parsed.error.issues, "Company lookup", "Company lookup is invalid."),
    );
  }

  const db = openRadarDatabase(databasePath);
  try {
    const row = db
      .prepare(
        `SELECT id, canonical_domain, name, website, description, industry, stage, employee_range,
                funding_amount, funding_date, careers_url, fit_category, fit_rationale, unknowns,
                review_status, lead_type, source, fixture, last_checked_at
         FROM companies WHERE id = ?`,
      )
      .get(parsed.data.id) as CompanyRow | undefined;
    if (!row) {
      throw new CompanyError("Company was not found.");
    }
    return toPersistedRecord(db, row);
  } finally {
    db.close();
  }
}

function slugName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "") || "unknown"
  );
}

function resolveDomain(company: SaveCompanyInput["company"]): {
  domain: string;
  identityKey: string;
  identityStatus: "resolved" | "unresolved";
} {
  const fromDomain = company.domain ? canonicalDomain(company.domain) : null;
  const fromWebsite = company.website ? canonicalDomain(company.website) : null;
  const domain = fromDomain ?? fromWebsite;
  if (fromDomain && fromWebsite && fromDomain !== fromWebsite) {
    throw new CompanyError("Company domain and website do not match.");
  }
  if (domain) {
    return { domain, identityKey: domain, identityStatus: "resolved" };
  }
  const provider = emptyToNull(company.provider);
  const externalId = emptyToNull(company.externalId);
  if (provider && externalId) {
    return {
      domain: `${slugName(company.name)}-${slugName(externalId)}.unresolved.invalid`,
      identityKey: `${provider}:${externalId}`,
      identityStatus: "unresolved",
    };
  }
  throw new CompanyError("Company is invalid at company.website: expected a domain or website.");
}

function fillNull(current: string | null, incoming: string | null): string | null {
  return current ?? incoming;
}

export function saveCompany(
  input: SaveCompanyInput,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
): SaveCompanyResult {
  const parsed = saveCompanyInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new CompanyError(
      invalidMessage(parsed.error.issues, "Company", "Company is invalid."),
    );
  }

  const company = parsed.data.company;
  const identity = resolveDomain(company);
  const domain = identity.domain;
  const timestamp = now.toISOString();
  const db = openRadarDatabase(databasePath);
  const provider = emptyToNull(company.provider);
  const externalId = emptyToNull(company.externalId);

  try {
    db.exec("BEGIN");
    const aliasMatch =
      provider && externalId
        ? (db
            .prepare("SELECT company_id FROM company_aliases WHERE provider = ? AND external_id = ?")
            .get(provider, externalId) as { company_id: number } | undefined)
        : undefined;
    const existing = (
      aliasMatch
        ? db
            .prepare(
              `SELECT id, canonical_domain, name, website, description, industry, stage, employee_range,
                      funding_amount, funding_date, careers_url, fit_category, fit_rationale, unknowns,
                      review_status, lead_type, source, fixture, last_checked_at
               FROM companies WHERE id = ?`,
            )
            .get(aliasMatch.company_id)
        : db
            .prepare(
              `SELECT id, canonical_domain, name, website, description, industry, stage, employee_range,
                      funding_amount, funding_date, careers_url, fit_category, fit_rationale, unknowns,
                      review_status, lead_type, source, fixture, last_checked_at
               FROM companies WHERE canonical_domain = ? OR identity_key = ?`,
            )
            .get(domain, identity.identityKey)
    ) as CompanyRow | undefined;

    let companyId: number;
    let status: SaveCompanyResult["status"];

    if (!existing) {
      const inserted = db
        .prepare(
          `INSERT INTO companies (
             canonical_domain, identity_key, identity_status, name, website, description, industry, stage, employee_range,
             funding_amount, funding_date, careers_url, fit_category, fit_rationale, unknowns,
             review_status, lead_type, source, fixture, created_at, updated_at, last_checked_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'networking', ?, ?, ?, ?, ?)`,
        )
        .run(
          domain,
          identity.identityKey,
          identity.identityStatus,
          company.name,
          emptyToNull(company.website) ?? (identity.identityStatus === "resolved" ? `https://${domain}` : null),
          emptyToNull(company.description),
          emptyToNull(company.industry),
          emptyToNull(company.stage),
          emptyToNull(company.employeeRange),
          emptyToNull(company.fundingAmount),
          emptyToNull(company.fundingDate),
          emptyToNull(company.careersUrl),
          parsed.data.fitCategory,
          parsed.data.fitRationale,
          parsed.data.unknowns,
          emptyToNull(company.source) ?? "manual",
          company.fixture === true ? 1 : 0,
          timestamp,
          timestamp,
          timestamp,
        );
      companyId = rowId(inserted.lastInsertRowid, "Company could not be saved.");
      status = "saved";
    } else {
      companyId = existing.id;
      status = "already_saved";
      db.prepare(
        `UPDATE companies SET
           website = ?, description = ?, industry = ?, stage = ?, employee_range = ?,
           funding_amount = ?, funding_date = ?, careers_url = ?, source = ?, updated_at = ?, last_checked_at = ?
         WHERE id = ?`,
      ).run(
        fillNull(existing.website, emptyToNull(company.website)),
        fillNull(existing.description, emptyToNull(company.description)),
        fillNull(existing.industry, emptyToNull(company.industry)),
        fillNull(existing.stage, emptyToNull(company.stage)),
        fillNull(existing.employee_range, emptyToNull(company.employeeRange)),
        fillNull(existing.funding_amount, emptyToNull(company.fundingAmount)),
        fillNull(existing.funding_date, emptyToNull(company.fundingDate)),
        fillNull(existing.careers_url, emptyToNull(company.careersUrl)),
        fillNull(existing.source, emptyToNull(company.source)),
        timestamp,
        timestamp,
        companyId,
      );
    }

    if (provider && externalId) {
      db.prepare(
        `INSERT INTO company_aliases (company_id, provider, external_id)
         VALUES (?, ?, ?)
         ON CONFLICT(provider, external_id) DO NOTHING`,
      ).run(companyId, provider, externalId);
    }

    const insertEvidence = db.prepare(
      `INSERT INTO evidence (company_id, source_url, observed_at, claim, source_type, fixture)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id, source_url, claim) DO NOTHING`,
    );
    for (const item of parsed.data.evidence) {
      insertEvidence.run(
        companyId,
        item.sourceUrl,
        item.observedAt,
        item.claim,
        item.sourceType,
        item.fixture ? 1 : 0,
      );
    }

    db.exec("COMMIT");
    return { id: companyId, status, canonicalDomain: existing?.canonical_domain ?? domain };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* The transaction may already be closed. */
    }
    if (error instanceof CompanyError || error instanceof RadarDatabaseError) {
      throw error;
    }
    throw new CompanyError("Company could not be saved.");
  } finally {
    db.close();
  }
}

export function countCompanies(databasePath = defaultRadarDatabasePath): number {
  const db = openRadarDatabase(databasePath);
  try {
    const row = db.prepare("SELECT COUNT(*) AS count FROM companies").get() as { count: number };
    return Number(row.count);
  } finally {
    db.close();
  }
}
