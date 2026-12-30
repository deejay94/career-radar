import type { DatabaseSync } from "node:sqlite";
import { canonicalDomain } from "./canonicalDomain.js";
import {
  companyResearchKey,
  officialCompanyWebsite,
  reconcileJobCompanies,
  resolveCanonicalCompany,
  websiteMatchesName,
} from "./companyIdentity.js";
import { sanitizeStoredContacts } from "./contacts.js";
import {
  classifyQualification,
  extractCompanyIntelligence,
  type CompanyIntelligence,
} from "./companyQualify.js";
import { htmlToText, normalizeJobFields } from "./normalizeJob.js";
import { listJobs, type StoredJob } from "./persistJobs.js";
import { parseHnPostText } from "./hnParse.js";
import { safeFetch, type SafeFetchOptions } from "./http.js";
import {
  readSearchCache,
  recordSearchUsage,
  writeSearchCache,
  type SearchClient,
  type SearchResult,
} from "./searchApi.js";

export const DEFAULT_QUALIFY_SEARCH_BUDGET = 30;
export const COMPANY_RESEARCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RESEARCH_CACHE_VERSION = 6;

export const PHASE_3A_SAMPLE = [
  "Sluicebox",
  "Taskade",
  "Pango.ai",
  "MANI",
  "NetBird",
  "Phaselaw",
  "WireScreen",
  "Tasig",
  "Solution Street",
  "XENOPS",
  "Turquoise",
  "Grafana Labs",
  "Turing",
  "Palantir",
  "Robinhood",
] as const;

const VERIFY_BEFORE_CLASSIFY = new Set([
  "palantir",
  "robinhood",
  "turing",
  "turing enterprise",
  "grafana labs",
  "grafana",
  "dropbox",
  "instacart",
  "squarespace",
  "databricks",
  "gusto",
  "anduril industries",
  "genesys",
]);

export type QualifyOptions = SafeFetchOptions & {
  now?: Date;
  searchClient?: SearchClient | null;
  searchBudget?: number;
  sampleNames?: string[];
  qualifyAll?: boolean;
  refresh?: boolean;
  ycCompanies?: Array<{ name: string; website?: string | null; ycBatch?: string | null; teamSize?: number | null; industry?: string | null }>;
};

export type QualifiedCompany = CompanyIntelligence & {
  id: number;
  lastVerified: string;
  openRoles: Array<{ title: string; url: string; verificationStatus: string | null; location: string | null }>;
  uncertainties: string[];
};

export type QualifyReport = {
  repairedHnJobs: number;
  relinkedJobs: number;
  companiesCreated: number;
  researched: number;
  cached: number;
  websiteFetches: number;
  searchRequests: number;
  searchCacheHits: number;
  estimatedCostUsd: number;
  companies: QualifiedCompany[];
  errors: string[];
};

export function repairStoredHnJobs(db: DatabaseSync): number {
  const jobs = listJobs(db).filter((job) => job.provider === "hacker-news" && job.description);
  let repaired = 0;
  for (const job of jobs) {
    const parsed = parseHnPostText(job.description ?? "", {
      threadKind: job.employmentType === "contract" ? "freelancer" : "hiring",
      commentId: job.externalId ? Number(job.externalId) : null,
    });
    if (!parsed || parsed.seekingWork) {
      continue;
    }
    const contacts = sanitizeStoredContacts(parsed.description, parsed.hiringContact, parsed.founderContact);
    const fields = normalizeJobFields({
      title: parsed.title,
      description: parsed.description,
      location: parsed.location,
      workplaceType: parsed.workplaceType,
      employmentType: parsed.employmentType ?? job.employmentType,
    });
    db.prepare(
      `UPDATE jobs SET
         company_name = ?, title = ?, description = ?, location = ?,
         remote_eligibility = ?, location_eligibility = ?, employment_eligibility = ?,
         hiring_contact = ?, founder_contact = ?, company_stage = COALESCE(?, company_stage),
         company_size = COALESCE(?, company_size), content_hash = ?
       WHERE id = ?`,
    ).run(
      parsed.companyName,
      fields.title,
      fields.description,
      fields.location,
      fields.remoteEligibility,
      fields.locationEligibility,
      fields.employmentEligibility,
      contacts.hiringContact,
      contacts.founderContact,
      parsed.companyStage,
      parsed.companySize,
      fields.contentHash,
      job.id,
    );
    const companyId = resolveCanonicalCompany(db, {
      name: parsed.companyName,
      website: parsed.companyWebsite,
      source: "hacker-news",
      sourceId: parsed.companyWebsite
        ? `domain:${parsed.companyWebsite}`
        : `hacker-news:${parsed.companyName.toLowerCase().replace(/[^a-z0-9]+/g, "") || job.canonicalUrl}`,
      companyStage: parsed.companyStage,
      now: new Date().toISOString(),
    });
    db.prepare("UPDATE jobs SET company_id = ? WHERE id = ?").run(companyId, job.id);
    repaired += 1;
  }
  return repaired;
}

export function repairStoredContacts(db: DatabaseSync): number {
  let updated = 0;
  for (const job of listJobs(db)) {
    const contacts = sanitizeStoredContacts(
      `${job.title} ${job.description ?? ""}`,
      job.hiringContact,
      job.founderContact,
    );
    if (contacts.hiringContact !== job.hiringContact || contacts.founderContact !== job.founderContact) {
      db.prepare("UPDATE jobs SET hiring_contact = ?, founder_contact = ? WHERE id = ?").run(
        contacts.hiringContact,
        contacts.founderContact,
        job.id,
      );
      updated += 1;
    }
  }
  return updated;
}

export async function runCompanyQualification(
  db: DatabaseSync,
  options: QualifyOptions = {},
): Promise<QualifyReport> {
  const now = options.now ?? new Date();
  const repairedHnJobs = repairStoredHnJobs(db);
  repairStoredContacts(db);
  clearUnofficialWebsites(db);
  if (options.refresh) {
    db.prepare(
      `UPDATE companies SET funding_stage = NULL, company_stage = NULL, employee_range = NULL,
         company_type = NULL, qualification = NULL, confidence = NULL, evidence_json = NULL,
         funding_stage_status = NULL, historical_funding_stage = NULL`,
    ).run();
    db.prepare("DELETE FROM company_research_cache").run();
  }
  const reconciled = reconcileJobCompanies(db, now);
  const jobs = listJobs(db).filter((job) => job.postingStatus === "open");
  const selected = options.qualifyAll
    ? selectCompaniesForQualification(db, jobs)
    : selectSampleCompanies(db, jobs, options.sampleNames ?? [...PHASE_3A_SAMPLE]);
  const searchBudget = options.searchBudget ?? DEFAULT_QUALIFY_SEARCH_BUDGET;
  let searchRequests = 0;
  let searchCacheHits = 0;
  let websiteFetches = 0;
  let researched = 0;
  let cached = 0;
  const errors: string[] = [];
  const companies: QualifiedCompany[] = [];

  for (const company of selected) {
    const key = companyResearchKey(company.name, company.website);
    if (!options.refresh) {
      const cachedRow = readResearchCache(db, key, now);
      if (cachedRow) {
        cached += 1;
        companies.push(attachRoles(cachedRow, jobs, company.id));
        continue;
      }
    }

    const relatedJobs = jobs.filter(
      (job) => namesMatch(job.companyName, company.name) && (job.companyId === company.id || job.companyId == null),
    );
    const storedWebsite = officialCompanyWebsite(company.website);
    let website = storedWebsite && websiteMatchesName(storedWebsite, company.name) ? storedWebsite : storedWebsite;
    if (website && !websiteMatchesName(website, company.name) && !relatedJobs.some((job) => jobMentionsWebsite(job, website!))) {
      website = relatedJobs.map((job) => websiteFromJob(job, company.name)).find(Boolean) ?? null;
    }
    if (!website) {
      website = relatedJobs.map((job) => websiteFromJob(job, company.name)).find(Boolean) ?? null;
    }

    const texts: Array<{ text: string; sourceUrl: string | null; confidence: "high" | "medium" | "low" }> = relatedJobs
      .filter((job) => job.description)
      .map((job) => ({
        text: job.description ?? "",
        sourceUrl: job.canonicalUrl,
        confidence: "high" as const,
      }));

    let identityVerified = false;
    if (website) {
      try {
        const pages = await fetchCompanyPages(website, options);
        websiteFetches += pages.fetches;
        if (pages.texts.some((page) => pageIdentifiesCompany(page.text, company.name, website))) {
          identityVerified = true;
          texts.push(...pages.texts);
          website = pages.website ?? website;
        } else {
          errors.push(`${company.name} website: fetched page did not identify the company`);
          website = storedWebsite && websiteMatchesName(storedWebsite, company.name) ? storedWebsite : null;
        }
      } catch (error) {
        errors.push(`${company.name} website: ${error instanceof Error ? error.message : "fetch failed"}`);
        if (!(website && websiteMatchesName(website, company.name))) {
          website = null;
        }
      }
    }

    const yc = matchYc(company.name, website, options.ycCompanies ?? []);
    const extractInput = {
      name: company.name,
      website,
      identityVerified,
      texts,
      ycAffiliation: yc.affiliation,
      ycBatch: yc.batch,
      storedStage: relatedJobs.find((job) => job.companyStage)?.companyStage ?? null,
      storedSize: relatedJobs.find((job) => job.companySize)?.companySize ?? null,
      storedIndustry: company.industry,
      founderContact: relatedJobs.find((job) => job.founderContact)?.founderContact ?? null,
      hiringContact: relatedJobs.find((job) => job.hiringContact)?.hiringContact ?? null,
      jobTitles: relatedJobs.map((job) => job.title),
    };
    let intelligence = extractCompanyIntelligence(extractInput);

    const mustVerify = VERIFY_BEFORE_CLASSIFY.has(company.name.toLowerCase());
    if ((needsSearch(intelligence) || mustVerify) && options.searchClient) {
      const query = mustVerify
        ? `"${company.name}" company publicly traded OR staffing OR marketplace OR employees`
        : `"${company.name}" company employees OR funding OR founded OR startup`;
      try {
        const cachedResults = readSearchCache(db, query, now);
        let results: SearchResult[] | null = cachedResults;
        if (cachedResults) {
          searchCacheHits += 1;
          recordSearchUsage(db, options.searchClient.provider, query, true, 0, now);
        } else if (searchRequests < searchBudget) {
          results = await options.searchClient.search(query);
          searchRequests += 1;
          writeSearchCache(db, query, options.searchClient.provider, results, now);
          recordSearchUsage(db, options.searchClient.provider, query, false, options.searchClient.costPerRequestUsd, now);
        }
        const accepted = (results ?? []).filter((result) => resultMatchesCompany(result, company.name, website));
        texts.push(
          ...accepted.map((result) => ({
            text: `${result.title} ${result.description}`,
            sourceUrl: result.url,
            confidence: "medium" as const,
          })),
        );
        if (!identityVerified) {
          const official = accepted.find((result) => websiteMatchesName(result.url, company.name));
          if (official) {
            const discovered = officialCompanyWebsite(official.url);
            if (discovered) {
              try {
                const pages = await fetchCompanyPages(discovered, options);
                websiteFetches += pages.fetches;
                if (pages.texts.some((page) => pageIdentifiesCompany(page.text, company.name, discovered))) {
                  website = discovered;
                  identityVerified = true;
                  texts.push(...pages.texts);
                }
              } catch (error) {
                errors.push(`${company.name} discovered website: ${error instanceof Error ? error.message : "fetch failed"}`);
              }
            }
          }
        }
        intelligence = extractCompanyIntelligence({
          ...extractInput,
          website,
          identityVerified,
          texts,
          storedStage: intelligence.fundingStage,
          storedSize: intelligence.employeeRange,
          storedIndustry: intelligence.industry,
        });
      } catch (error) {
        errors.push(`${company.name} search: ${error instanceof Error ? error.message : "search failed"}`);
      }
    }

    if (!identityVerified) {
      intelligence = {
        ...intelligence,
        website: website && websiteMatchesName(website, company.name) ? website : null,
        identityVerified: false,
        fieldConfidences: { ...intelligence.fieldConfidences, identity: website ? "medium" : "low" },
      };
    }

    persistIntelligence(db, company.id, intelligence, now);
    writeResearchCache(db, key, company.id, intelligence, now);
    researched += 1;
    companies.push(attachRoles({ ...intelligence, lastVerified: now.toISOString() }, jobs, company.id));
  }

  return {
    repairedHnJobs,
    relinkedJobs: reconciled.relinked,
    companiesCreated: reconciled.created,
    researched,
    cached,
    websiteFetches,
    searchRequests,
    searchCacheHits,
    estimatedCostUsd: searchRequests * 0.005,
    companies,
    errors,
  };
}

function clearUnofficialWebsites(db: DatabaseSync): void {
  const rows = db.prepare("SELECT id, name, website FROM companies WHERE website IS NOT NULL").all() as Array<{
    id: number;
    name: string;
    website: string;
  }>;
  for (const row of rows) {
    if (!officialCompanyWebsite(row.website)) {
      db.prepare("UPDATE companies SET website = NULL, canonical_domain = NULL WHERE id = ?").run(row.id);
    }
  }
}

function selectCompaniesForQualification(
  db: DatabaseSync,
  jobs: StoredJob[],
): Array<{
  id: number;
  name: string;
  website: string | null;
  industry: string | null;
  teamSize: number | null;
  companyStage: string | null;
}> {
  const companies = db
    .prepare("SELECT id, name, website, industry, team_size, company_stage FROM companies")
    .all() as Array<Record<string, unknown>>;
  const selected = companies
    .map((company) => {
      const id = Number(company.id);
      const related = jobs.filter((job) => job.companyId === id);
      const priority = related.some((job) => job.locationEligibility === "meets")
        ? 0
        : related.some((job) => job.locationEligibility === "unknown")
          ? 1
          : related.length > 0
            ? 2
            : 3;
      return {
        id,
        name: String(company.name),
        website: officialCompanyWebsite(company.website == null ? null : String(company.website)),
        industry: company.industry == null ? null : String(company.industry),
        teamSize: company.team_size == null ? null : Number(company.team_size),
        companyStage: company.company_stage == null ? null : String(company.company_stage),
        priority,
        hasJobs: related.length > 0,
      };
    })
    .filter((company) => company.hasJobs)
    .sort((left, right) => left.priority - right.priority || left.name.localeCompare(right.name));
  return selected.map(({ priority: _priority, hasJobs: _hasJobs, ...company }) => company);
}

function selectSampleCompanies(
  db: DatabaseSync,
  jobs: StoredJob[],
  sampleNames: string[],
): Array<{
  id: number;
  name: string;
  website: string | null;
  industry: string | null;
  teamSize: number | null;
  companyStage: string | null;
}> {
  const companies = db
    .prepare("SELECT id, name, website, industry, team_size, company_stage FROM companies")
    .all() as Array<Record<string, unknown>>;
  const selected: Array<{
    id: number;
    name: string;
    website: string | null;
    industry: string | null;
    teamSize: number | null;
    companyStage: string | null;
  }> = [];

  for (const wanted of sampleNames) {
    const job = jobs.find((item) => namesMatch(item.companyName, wanted));
    const company =
      companies.find((item) => namesMatch(String(item.name), wanted)) ??
      (job?.companyId
        ? companies.find((item) => Number(item.id) === job.companyId)
        : undefined);
    if (!company && !job) {
      continue;
    }
    const id = company ? Number(company.id) : job!.companyId;
    if (!id || selected.some((item) => item.id === id)) {
      continue;
    }
    selected.push({
      id,
      name: job?.companyName && namesMatch(job.companyName, wanted) ? job.companyName : String(company?.name ?? wanted),
      website: officialCompanyWebsite(company?.website == null ? null : String(company.website)),
      industry: company?.industry == null ? null : String(company.industry),
      teamSize: company?.team_size == null ? null : Number(company.team_size),
      companyStage: company?.company_stage == null ? job?.companyStage ?? null : String(company.company_stage),
    });
  }
  return selected;
}

async function fetchCompanyPages(
  website: string,
  options: SafeFetchOptions,
): Promise<{
  website: string | null;
  fetches: number;
  texts: Array<{ text: string; sourceUrl: string | null; confidence: "high" | "medium" | "low" }>;
}> {
  const official = officialCompanyWebsite(website);
  if (!official) {
    return { website: null, fetches: 0, texts: [] };
  }
  const homepage = await safeFetch(official, options);
  const texts = [
    {
      text: extractPublicPageText(homepage.body),
      sourceUrl: homepage.url,
      confidence: "high" as const,
    },
  ];
  let fetches = 1;
  const about = findAboutUrl(homepage.url, homepage.body);
  if (about) {
    try {
      const page = await safeFetch(about, options);
      fetches += 1;
      texts.push({
        text: extractPublicPageText(page.body),
        sourceUrl: page.url,
        confidence: "high",
      });
    } catch {
      // About pages are optional; homepage evidence is enough to continue.
    }
  }
  return { website: official, fetches, texts };
}

function extractPublicPageText(html: string): string {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
  const description =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i)?.[1] ??
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    "";
  return htmlToText(`${title} ${description} ${html.slice(0, 8000)}`);
}

function findAboutUrl(pageUrl: string, html: string): string | null {
  const match = html.match(/href=["']([^"']*about[^"']*)["']/i);
  if (!match?.[1]) {
    return null;
  }
  try {
    const url = new URL(match[1], pageUrl);
    const pageHost = canonicalDomain(pageUrl);
    const aboutHost = canonicalDomain(url.toString());
    return pageHost && aboutHost === pageHost ? url.toString() : null;
  } catch {
    return null;
  }
}

function needsSearch(intelligence: CompanyIntelligence): boolean {
  return (
    intelligence.qualification === "needs_research" ||
    intelligence.qualification === "likely_primary" ||
    intelligence.companyType === "unknown" ||
    (!intelligence.fundingStage && intelligence.employeeCount == null)
  );
}

function resultMatchesCompany(result: SearchResult, name: string, website: string | null): boolean {
  const title = result.title.toLowerCase();
  const haystack = `${result.title} ${result.description} ${result.url}`.toLowerCase();
  const domain = website ? canonicalDomain(website) : null;
  const titleMatches = title.includes(name.toLowerCase()) || Boolean(domain && title.includes(domain));
  if (/\b(former|alum(?:ni|s)?|mafia|ex-)\b/i.test(`${result.title} ${result.description}`)) {
    return false;
  }
  return titleMatches && (haystack.includes(name.toLowerCase()) || Boolean(domain && haystack.includes(domain)));
}

function pageIdentifiesCompany(text: string, name: string, website: string | null): boolean {
  const haystack = text.toLowerCase();
  const domain = website ? canonicalDomain(website) : null;
  return haystack.includes(name.toLowerCase()) || Boolean(domain && haystack.includes(domain));
}

function websiteFromJob(job: StoredJob, name: string): string | null {
  const fromText = [...(job.description ?? "").matchAll(/https?:\/\/[^\s)]+/gi)]
    .map((match) => officialCompanyWebsite(match[0]?.replace(/[.,;]+$/, "") ?? ""))
    .find((website) => website && websiteMatchesName(website, name));
  return fromText ?? null;
}

function jobMentionsWebsite(job: StoredJob, website: string): boolean {
  const domain = canonicalDomain(website);
  return Boolean(domain && `${job.description ?? ""} ${job.canonicalUrl}`.toLowerCase().includes(domain));
}

function matchYc(
  name: string,
  website: string | null,
  ycCompanies: Array<{ name: string; website?: string | null; ycBatch?: string | null }>,
): { affiliation: "confirmed" | "unconfirmed" | "unknown"; batch: string | null } {
  const domain = website ? canonicalDomain(website) : null;
  const match = ycCompanies.find((company) => {
    const companyDomain = company.website ? canonicalDomain(company.website) : null;
    const left = company.name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const right = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    return (domain && companyDomain && domain === companyDomain) || Boolean(left && right && left === right);
  });
  if (match) {
    return { affiliation: "confirmed", batch: match.ycBatch ?? null };
  }
  return { affiliation: "unknown", batch: null };
}

function persistIntelligence(db: DatabaseSync, companyId: number, intelligence: CompanyIntelligence, now: Date): void {
  db.prepare(
    `UPDATE companies SET
       name = ?, website = ?, description = ?, industry = COALESCE(?, industry),
       company_type = ?, funding_stage = ?, company_stage = ?,
       funding_stage_status = ?, historical_funding_stage = ?,
       employee_range = ?, team_size = COALESCE(?, team_size), founding_year = ?,
       yc_affiliation = ?, builds_ai_products = ?, founder_contact = ?, hiring_contact = ?,
       qualification = ?, confidence = ?, identity_confidence = ?, stage_confidence = ?,
       headcount_confidence = ?, type_confidence = ?, identity_verified = ?,
       evidence_json = ?, last_verified = ?, canonical_id = ?
     WHERE id = ?`,
  ).run(
    intelligence.name,
    intelligence.website,
    intelligence.description,
    intelligence.industry,
    intelligence.companyType,
    intelligence.fundingStage,
    intelligence.fundingStage,
    intelligence.fundingStageStatus,
    intelligence.historicalFundingStage,
    intelligence.employeeRange,
    intelligence.employeeCount,
    intelligence.foundingYear,
    intelligence.ycAffiliation,
    intelligence.buildsAiProducts == null ? null : intelligence.buildsAiProducts ? 1 : 0,
    intelligence.founderContact,
    intelligence.hiringContact,
    intelligence.qualification,
    intelligence.confidence,
    intelligence.fieldConfidences.identity,
    intelligence.fieldConfidences.fundingStage,
    intelligence.fieldConfidences.headcount,
    intelligence.fieldConfidences.companyType,
    intelligence.identityVerified ? 1 : 0,
    JSON.stringify(intelligence.evidence),
    now.toISOString(),
    companyId,
    companyId,
  );
  db.prepare("DELETE FROM company_evidence WHERE company_id = ?").run(companyId);
  const insert = db.prepare(
    `INSERT INTO company_evidence (company_id, field, value, source_url, excerpt, confidence, verified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const item of intelligence.evidence) {
    insert.run(companyId, item.field, item.value, item.sourceUrl, item.excerpt, item.confidence, now.toISOString());
  }
}

function readResearchCache(db: DatabaseSync, key: string, now: Date): (CompanyIntelligence & { lastVerified: string }) | null {
  const row = db.prepare("SELECT payload_json, researched_at FROM company_research_cache WHERE company_key = ?").get(key) as
    | { payload_json: string; researched_at: string }
    | undefined;
  if (!row) return null;
  if (now.getTime() - Date.parse(row.researched_at) >= COMPANY_RESEARCH_TTL_MS) return null;
  try {
    const parsed = JSON.parse(row.payload_json) as CompanyIntelligence & { lastVerified: string; cacheVersion?: number };
    if (parsed.cacheVersion !== RESEARCH_CACHE_VERSION || !parsed.fieldConfidences) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeResearchCache(
  db: DatabaseSync,
  key: string,
  companyId: number,
  intelligence: CompanyIntelligence,
  now: Date,
): void {
  db.prepare(
    `INSERT INTO company_research_cache (company_key, company_id, researched_at, payload_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(company_key) DO UPDATE SET
       company_id = excluded.company_id,
       researched_at = excluded.researched_at,
       payload_json = excluded.payload_json`,
  ).run(
    key,
    companyId,
    now.toISOString(),
    JSON.stringify({ ...intelligence, lastVerified: now.toISOString(), cacheVersion: RESEARCH_CACHE_VERSION }),
  );
}

function attachRoles(
  intelligence: CompanyIntelligence & { lastVerified: string },
  jobs: StoredJob[],
  companyId: number,
): QualifiedCompany {
  const openRoles = jobs
    .filter((job) => job.companyId === companyId && namesMatch(job.companyName, intelligence.name))
    .map((job) => ({
      title: job.title,
      url: job.canonicalUrl,
      verificationStatus: job.verificationStatus,
      location: job.location,
    }));
  const uncertainties: string[] = [];
  if (!intelligence.fundingStage) uncertainties.push("current funding stage unknown");
  if (intelligence.fundingStageStatus === "historical") {
    uncertainties.push(`historical funding stage ${intelligence.historicalFundingStage ?? "unknown"} is not treated as current`);
  }
  if (intelligence.employeeCount == null) uncertainties.push("employee count unknown");
  if (intelligence.companyType === "unknown") uncertainties.push("company type unknown");
  if (!intelligence.website) uncertainties.push("company website unknown");
  if (!intelligence.identityVerified) uncertainties.push("company identity is not independently verified");
  if (intelligence.ycAffiliation === "confirmed" && !intelligence.fundingStage) {
    uncertainties.push("YC affiliation is confirmed, but funding stage is still unknown");
  }
  return { ...intelligence, id: companyId, openRoles, uncertainties };
}

function namesMatch(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/\((?:yc\s*)?[swfx]\d{2}.*?\)/g, " ")
      .replace(/\((?:pre[- ]seed|seed(?:[- ]stage)?|series\s+[a-d]).*?\)/g, " ")
      .replace(/\b(labs|inc|llc|ltd|enterprise)\b/g, " ")
      .replace(/[^a-z0-9]+/g, "");
  const a = normalize(left);
  const b = normalize(right);
  return Boolean(a && b && (a === b || a.startsWith(b) || b.startsWith(a)));
}

export { classifyQualification };
