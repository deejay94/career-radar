import type { DatabaseSync } from "node:sqlite";
import { canonicalDomain } from "./canonicalDomain.js";
import { rowId } from "./db.js";

const SHARED_HOSTS = new Set([
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "dover.com",
  "workable.com",
  "rippling.com",
  "startup.jobs",
  "ycombinator.com",
  "algolia.com",
  "news.ycombinator.com",
  "linkedin.com",
  "docs.google.com",
  "google.com",
  "pitchbook.com",
  "tracxn.com",
  "crunchbase.com",
  "wikipedia.org",
  "businessinsider.com",
  "fortune.com",
  "techcrunch.com",
  "dealroom.co",
  "rocketreach.co",
  "wellfound.com",
  "angel.co",
  "thefreshdev.com",
  "tally.so",
]);

export function normalizeCompanyName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\((?:yc\s*)?[sw]\d{2}.*?\)/g, " ")
    .replace(/\((?:pre[- ]seed|seed(?:[- ]stage)?|series\s+[a-d]).*?\)/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

export function websiteMatchesName(website: string, name: string): boolean {
  const domain = canonicalDomain(website);
  const token = (domain?.split(".")[0] ?? "").replace(/[^a-z0-9]+/g, "");
  const normalized = normalizeCompanyName(name).replace(/(?:labs|inc|llc|ltd|enterprise)$/g, "");
  if (!token || !normalized) {
    return false;
  }
  if (token === normalized) {
    return true;
  }
  const stripped = token.replace(/(?:hq|app|inc|ai|labs)$/g, "");
  return stripped === normalized && normalized.length >= 4;
}

export function officialCompanyWebsite(value: string | null | undefined): string | null {
  if (!value?.trim()) {
    return null;
  }
  try {
    const host = canonicalDomain(value);
    if (!host || [...SHARED_HOSTS].some((item) => host === item || host.endsWith(`.${item}`))) {
      return null;
    }
    return new URL(value.includes("://") ? value : `https://${value}`).origin;
  } catch {
    return null;
  }
}

export function companyResearchKey(name: string, website: string | null): string {
  const domain = website ? canonicalDomain(website) : null;
  return domain ? `domain:${domain}` : `name:${normalizeCompanyName(name)}`;
}

export function resolveCanonicalCompany(
  db: DatabaseSync,
  input: {
    name: string;
    website?: string | null;
    source: string;
    sourceId: string;
    ycBatch?: string | null;
    companyStage?: string | null;
    now: string;
  },
): number {
  const website = officialCompanyWebsite(input.website);
  const domain = website ? canonicalDomain(website) : null;
  const nameKey = normalizeCompanyName(input.name);

  if (domain) {
    const byDomain = db.prepare("SELECT id FROM companies WHERE canonical_domain = ?").get(domain) as
      | { id: number }
      | undefined;
    if (byDomain) {
      touchCompany(db, byDomain.id, input.name, website, domain, input.now);
      return byDomain.id;
    }
  }

  if (nameKey) {
    const named = listCompanyIdentities(db).find((company) => {
      if (normalizeCompanyName(company.name) !== nameKey) {
        return false;
      }
      if (domain && company.canonicalDomain && company.canonicalDomain !== domain) {
        return false;
      }
      return true;
    });
    if (named) {
      touchCompany(db, named.id, input.name, website ?? named.website, domain ?? named.canonicalDomain, input.now);
      return named.id;
    }
  }

  const existing = db
    .prepare("SELECT id FROM companies WHERE source = ? AND source_id = ?")
    .get(input.source, input.sourceId) as { id: number } | undefined;
  if (existing) {
    touchCompany(db, existing.id, input.name, website, domain, input.now);
    return existing.id;
  }

  const result = db
    .prepare(
      `INSERT INTO companies (
         source, source_id, name, website, canonical_domain, yc_batch, industry, team_size, company_stage, location, hiring_hint, last_seen
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.source,
      input.sourceId,
      input.name,
      website,
      domain,
      input.ycBatch ?? null,
      null,
      null,
      input.companyStage ?? null,
      null,
      null,
      input.now,
    );
  return Number(result.lastInsertRowid);
}

export function reconcileJobCompanies(db: DatabaseSync, now = new Date()): { relinked: number; created: number } {
  const jobs = db
    .prepare(
      `SELECT id, company_id, company_name, provider, board_id, canonical_url, source_url, company_stage, description
       FROM jobs`,
    )
    .all() as Array<Record<string, unknown>>;
  let relinked = 0;
  let created = 0;
  const before = Number((db.prepare("SELECT COUNT(*) AS count FROM companies").get() as { count: number }).count);

  for (const job of jobs) {
    const name = String(job.company_name ?? "unknown");
    const description = job.description == null ? "" : String(job.description);
    const websiteFromText = [...description.matchAll(/https?:\/\/[^\s)]+/gi)]
      .map((match) => officialCompanyWebsite(match[0]?.replace(/[.,;]+$/, "") ?? ""))
      .find((website) => website && websiteMatchesName(website, name)) ?? null;
    const website =
      websiteFromText ??
      officialCompanyWebsite(String(job.source_url ?? "")) ??
      officialCompanyWebsite(String(job.canonical_url ?? ""));
    const source =
      job.provider === "startup-jobs" ? "startup-jobs" : job.provider === "hacker-news" ? "hacker-news" : "discovered";
    const sourceId =
      website && canonicalDomain(website)
        ? `domain:${canonicalDomain(website)}`
        : `${source}:${normalizeCompanyName(name) || String(job.canonical_url)}`;
    const companyId = resolveCanonicalCompany(db, {
      name,
      website,
      source,
      sourceId,
      companyStage: job.company_stage == null ? null : String(job.company_stage),
      now: now.toISOString(),
    });
    if (Number(job.company_id) !== companyId) {
      db.prepare("UPDATE jobs SET company_id = ? WHERE id = ?").run(companyId, Number(job.id));
      relinked += 1;
    }
    const linked = db.prepare("SELECT name FROM companies WHERE id = ?").get(companyId) as { name: string } | undefined;
    if (linked && normalizeCompanyName(linked.name) !== normalizeCompanyName(name) && !normalizeCompanyName(linked.name).startsWith(normalizeCompanyName(name))) {
      const corrected = resolveCanonicalCompany(db, {
        name,
        website,
        source,
        sourceId: `${source}:${normalizeCompanyName(name) || String(job.canonical_url)}`,
        companyStage: job.company_stage == null ? null : String(job.company_stage),
        now: now.toISOString(),
      });
      if (corrected !== companyId) {
        db.prepare("UPDATE jobs SET company_id = ? WHERE id = ?").run(corrected, Number(job.id));
        relinked += 1;
      }
    }
  }

  const after = Number((db.prepare("SELECT COUNT(*) AS count FROM companies").get() as { count: number }).count);
  created = Math.max(0, after - before);
  return { relinked, created };
}

function touchCompany(
  db: DatabaseSync,
  id: number,
  name: string,
  website: string | null,
  domain: string | null,
  now: string,
): void {
  db.prepare(
    `UPDATE companies
     SET name = CASE WHEN length(name) > 80 THEN ? ELSE name END,
         website = COALESCE(website, ?),
         canonical_domain = COALESCE(canonical_domain, ?),
         last_seen = ?,
         canonical_id = COALESCE(canonical_id, id)
     WHERE id = ?`,
  ).run(name, website, domain, now, id);
}

function listCompanyIdentities(db: DatabaseSync): Array<{
  id: number;
  name: string;
  website: string | null;
  canonicalDomain: string | null;
}> {
  return (
    db.prepare("SELECT id, name, website, canonical_domain FROM companies").all() as Array<Record<string, unknown>>
  ).map((row) => ({
    id: rowId(row.id as number, "Company id is invalid."),
    name: String(row.name),
    website: row.website == null ? null : String(row.website),
    canonicalDomain: row.canonical_domain == null ? null : String(row.canonical_domain),
  }));
}
