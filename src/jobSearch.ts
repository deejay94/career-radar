import type { DatabaseSync } from "node:sqlite";
import { detectAts, isAggregatorHost, looksLikeCareersUrl, pageLooksInvalid } from "./ats.js";
import { canonicalDomain } from "./canonicalDomain.js";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";
import { loadDiscoveryConfig, type DiscoveryConfig } from "./discoveryConfig.js";
import type { CompanyInput } from "./importCompanies.js";
import {
  readSearchCache,
  recordSearchUsage,
  writeSearchCache,
  type SearchClient,
  type SearchResult,
} from "./searchApi.js";
import { UnsafeUrlError } from "./safeUrl.js";

export const JOB_SEARCH_BUDGET = 20;

export const TARGET_JOB_TITLES = [
  "Forward Deployed Engineer",
  "Product Engineer",
  "AI Product Engineer",
  "Applied AI Engineer",
  "AI Software Engineer",
  "Founding Engineer",
  "AI Engineering Intern",
  "AI Engineering Contractor",
] as const;

const POC_LOCATION_CLAUSE = '(remote OR "Washington, DC" OR "Washington DC" OR "District of Columbia")';
const ATS_CLAUSE =
  "(site:boards.greenhouse.io OR site:job-boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com OR site:jobs.dover.com OR site:apply.workable.com)";
const EXCLUDE_CLAUSE = "-site:ycombinator.com -site:workatastartup.com -site:linkedin.com -site:indeed.com";

const JOB_BOARD_HOSTS = new Set([
  "linkedin.com",
  "indeed.com",
  "glassdoor.com",
  "ycombinator.com",
  "workatastartup.com",
  "dice.com",
  "builtin.com",
  "simplyhired.com",
  "monster.com",
  "careerbuilder.com",
  "ziprecruiter.com",
  "aijobs.com",
  "internships.com",
  "internpilot.com",
  "fwddeploy.com",
  "topfdejobs.com",
  "deployaijobs.com",
  "jobright.ai",
  "virtualvocations.com",
  "devopsprojectshq.com",
  "wellfound.com",
  "angel.co",
  "thefreshdev.com",
  "otta.com",
  "levels.fyi",
  "startup.jobs",
]);

const ATS_HOSTS = new Set([
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "dover.com",
  "workable.com",
  "rippling.com",
  "startup.jobs",
  "ycombinator.com",
]);

export type JobLead = {
  companyName: string;
  title: string;
  url: string;
  location: string | null;
  sourceQuery: string;
};

export type ValidatedJob = JobLead & {
  ycConfirmed: boolean;
  ycName: string | null;
  ycDomain: string | null;
  status: "valid" | "invalid" | "duplicate";
  reason: string | null;
};

export type JobSearchReport = {
  queries: string[];
  requests: number;
  cachedHits: number;
  estimatedCostUsd: number;
  rawResults: number;
  duplicates: number;
  invalid: number;
  validJobs: ValidatedJob[];
  ycJobs: ValidatedJob[];
  otherJobs: ValidatedJob[];
  invalidJobs: ValidatedJob[];
};

export function buildJobSearchQueries(config: DiscoveryConfig = loadDiscoveryConfig()): string[] {
  const pocQueries = TARGET_JOB_TITLES.flatMap((title) => [
    `"${title}" ${POC_LOCATION_CLAUSE} ${ATS_CLAUSE} ${EXCLUDE_CLAUSE}`,
    `"${title}" ${POC_LOCATION_CLAUSE} (careers OR jobs OR apply) ${EXCLUDE_CLAUSE}`,
  ]);
  const extraQueries = [
    `"Forward Deployed Engineer" (internship OR contract OR "full-time") ${POC_LOCATION_CLAUSE} ${EXCLUDE_CLAUSE}`,
    `"Product Engineer" (internship OR contract) ${POC_LOCATION_CLAUSE} ${ATS_CLAUSE} ${EXCLUDE_CLAUSE}`,
    `"Founding Engineer" ${POC_LOCATION_CLAUSE} ${ATS_CLAUSE} ${EXCLUDE_CLAUSE}`,
    `"AI Engineering Intern" OR "AI Engineer Intern" ${POC_LOCATION_CLAUSE} ${EXCLUDE_CLAUSE}`,
  ];
  const expanded = config.titles
    .filter((title) => !TARGET_JOB_TITLES.includes(title as (typeof TARGET_JOB_TITLES)[number]))
    .flatMap((title) => [
      `"${title}" ${config.locationClause} ${ATS_CLAUSE} ${EXCLUDE_CLAUSE}`,
      `"${title}" ${config.locationClause} (internship OR contract OR "full-time") ${EXCLUDE_CLAUSE}`,
    ]);
  return uniqueQueries([...pocQueries, ...extraQueries, ...expanded]).slice(0, config.queryLimit);
}

function uniqueQueries(queries: string[]): string[] {
  return [...new Set(queries)];
}

export function extractJobLead(result: SearchResult, sourceQuery: string): JobLead | null {
  if (isBlockedJobHost(result.url)) {
    return null;
  }

  const parsed = parseSearchTitle(result.title);
  const ats = detectAts(result.url);
  const parsedCompany = parsed.companyName && !isGenericCompanyName(parsed.companyName) ? parsed.companyName : null;
  const atsCompany = companyFromAts(ats?.boardId ?? null);
  const companyName =
    parsedCompany && (!ats?.boardId || companyRelatedToBoard(parsedCompany, ats.boardId))
      ? parsedCompany
      : (atsCompany ?? parsedCompany ?? companyFromHost(result.url));
  const title = parsed.title || result.title;
  if (!companyName || !title || !matchesTargetRole(title)) {
    return null;
  }

  return {
    companyName,
    title,
    url: canonicalizeJobUrl(result.url),
    location: extractLocation(`${result.title} ${result.description}`),
    sourceQuery,
  };
}

export function parseSearchTitle(value: string): { title: string; companyName: string | null } {
  const cleaned = value.replace(/\s+/g, " ").trim().replace(/^Job Application for\s+/i, "");
  const atMatch = cleaned.match(/^(.*?)\s+(?:at|@)\s+(.+)$/i);
  if (atMatch?.[1] && atMatch[2]) {
    return { title: atMatch[1].trim(), companyName: stripCompanySuffix(atMatch[2]) };
  }
  const dashMatch = cleaned.match(/^(.*)\s+[-|]\s+([^-|]+)$/);
  if (dashMatch?.[1] && dashMatch[2] && !/careers?|jobs?/i.test(dashMatch[2])) {
    const left = dashMatch[1].trim();
    const right = stripCompanySuffix(dashMatch[2]);
    if (looksLikeJobTitle(left)) {
      return { title: left, companyName: right };
    }
    if (looksLikeJobTitle(right)) {
      return { title: right, companyName: left };
    }
  }
  return { title: cleaned, companyName: null };
}

export function looksLikeJobTitle(value: string): boolean {
  return /\b(engineer|intern|contractor|developer|founding)\b/i.test(value);
}

export function matchesTargetRole(title: string, titles: string[] = [...TARGET_JOB_TITLES]): boolean {
  if (
    /\bforward[- ]deployed(?: software)? engineer\b/i.test(title) ||
    /\bdeployed engineer\b/i.test(title) ||
    /\bproduct(?: software)? engineer\b/i.test(title) ||
    /\bai product engineer\b/i.test(title) ||
    /\bapplied ai(?: software)? engineer\b/i.test(title) ||
    /\bai software engineer\b/i.test(title) ||
    /\bai engineer\b/i.test(title) ||
    /\bfounding engineer\b/i.test(title) ||
    /\bai engineering intern\b/i.test(title) ||
    /\bai engineer intern\b/i.test(title) ||
    /\bai engineering contractor\b/i.test(title)
  ) {
    return true;
  }
  return titles.some((target) => new RegExp(`\\b${escapeRegExp(target)}\\b`, "i").test(title));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isSpecificJobUrl(urlValue: string): boolean {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return false;
  }
  if (isBlockedJobHost(urlValue)) {
    return false;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  const ats = detectAts(urlValue);

  if (ats?.provider === "greenhouse") {
    return parts.includes("jobs") && parts.length >= 3;
  }
  if (ats?.provider === "lever" || ats?.provider === "ashby") {
    return parts.length >= 2;
  }
  if (ats?.provider === "dover" || ats?.provider === "workable" || ats?.provider === "rippling") {
    return parts.length >= 2;
  }
  if (ats?.provider === "notion") {
    return false;
  }

  if (looksLikeCareersUrl(urlValue) && parts.length <= 1) {
    return false;
  }
  if (parts.length < 2) {
    return false;
  }
  return /\/(job|jobs|career|careers|position|opening|role|apply)\b/i.test(url.pathname);
}

export function postingLooksExpired(html: string, urlValue: string): boolean {
  if (pageLooksInvalid(html, urlValue)) {
    return true;
  }
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "";
  const text = `${title} ${html.slice(0, 5000)}`;
  return /\b(no longer (available|accepting)|position (has been )?filled|job (is )?closed|posting (has )?expired|job not found)\b/i.test(
    text,
  );
}

export function postingLooksLikeJob(html: string, expectedTitle: string): boolean {
  if (/application\/ld\+json/i.test(html) && /JobPosting/i.test(html)) {
    return true;
  }
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "";
  const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "";
  const haystack = `${title} ${heading}`.replace(/<[^>]+>/g, " ").toLowerCase();
  const needle = expectedTitle.toLowerCase().replace(/\s+/g, " ").trim();
  if (needle.length >= 8 && haystack.includes(needle.slice(0, Math.min(needle.length, 28)))) {
    return true;
  }
  return /\b(apply|job posting|open role|responsibilities)\b/i.test(haystack);
}

export function matchYcCompany(
  lead: JobLead,
  companies: CompanyInput[],
): { ycConfirmed: boolean; ycName: string | null; ycDomain: string | null } {
  const leadDomain = canonicalDomain(lead.url);
  const leadName = normalizeCompanyName(lead.companyName);
  const ats = detectAts(lead.url);
  const onSharedAts = Boolean(leadDomain && [...ATS_HOSTS].some((host) => leadDomain === host || leadDomain.endsWith(`.${host}`)));

  for (const company of companies) {
    const domain = company.website ? canonicalDomain(company.website) : null;
    const name = normalizeCompanyName(company.name);
    const domainMatch = Boolean(
      !onSharedAts &&
        domain &&
        leadDomain &&
        (leadDomain === domain || leadDomain.endsWith(`.${domain}`)),
    );
    const boardMatch = Boolean(
      ats?.boardId &&
        (normalizeCompanyName(ats.boardId) === name ||
          (domain && normalizeCompanyName(ats.boardId) === normalizeCompanyName(domain.split(".")[0] ?? ""))),
    );
    const nameMatch = Boolean(leadName && name && leadName === name && (!onSharedAts || boardMatch));
    if (domainMatch || nameMatch || boardMatch) {
      return { ycConfirmed: true, ycName: company.name, ycDomain: domain };
    }
  }

  return { ycConfirmed: false, ycName: null, ycDomain: null };
}

export function dedupeJobs(jobs: ValidatedJob[]): { unique: ValidatedJob[]; duplicates: ValidatedJob[] } {
  const seen = new Set<string>();
  const unique: ValidatedJob[] = [];
  const duplicates: ValidatedJob[] = [];
  for (const job of jobs) {
    const key = `${canonicalizeJobUrl(job.url)}|${normalizeCompanyName(job.companyName)}|${job.title.toLowerCase()}`;
    if (seen.has(canonicalizeJobUrl(job.url)) || seen.has(key)) {
      duplicates.push({ ...job, status: "duplicate", reason: "Duplicate job URL or company/title pair." });
      continue;
    }
    seen.add(canonicalizeJobUrl(job.url));
    seen.add(key);
    unique.push(job);
  }
  return { unique, duplicates };
}

export async function runJobFirstSearch(
  db: DatabaseSync,
  ycCompanies: CompanyInput[],
  client: SearchClient,
  options: SafeFetchOptions & { now?: Date; budget?: number } = {},
): Promise<JobSearchReport> {
  const now = options.now ?? new Date();
  const budget = options.budget ?? JOB_SEARCH_BUDGET;
  const queries = buildJobSearchQueries().slice(0, budget);
  let requests = 0;
  let cachedHits = 0;
  let estimatedCostUsd = 0;
  let rawResults = 0;
  const extracted: JobLead[] = [];

  for (const query of queries) {
    if (requests >= budget) {
      break;
    }
    const cached = readSearchCache(db, query, now);
    let results = cached;
    if (results) {
      cachedHits += 1;
      recordSearchUsage(db, client.provider, query, true, 0, now);
    } else {
      results = await client.search(query);
      requests += 1;
      estimatedCostUsd += client.costPerRequestUsd;
      writeSearchCache(db, query, client.provider, results, now);
      recordSearchUsage(db, client.provider, query, false, client.costPerRequestUsd, now);
    }
    rawResults += results.length;
    for (const result of results) {
      const lead = extractJobLead(result, query);
      if (lead) {
        extracted.push(lead);
      }
    }
  }

  const validated: ValidatedJob[] = [];
  for (const lead of extracted) {
    validated.push(await validateJobLead(lead, ycCompanies, options));
  }

  const { unique, duplicates } = dedupeJobs(validated.filter((job) => job.status !== "invalid"));
  const invalidJobs = validated.filter((job) => job.status === "invalid");
  const validJobs = unique.filter((job) => job.status === "valid");

  return {
    queries,
    requests,
    cachedHits,
    estimatedCostUsd,
    rawResults,
    duplicates: duplicates.length,
    invalid: invalidJobs.length,
    validJobs,
    ycJobs: validJobs.filter((job) => job.ycConfirmed),
    otherJobs: validJobs.filter((job) => !job.ycConfirmed),
    invalidJobs,
  };
}

async function validateJobLead(
  lead: JobLead,
  ycCompanies: CompanyInput[],
  options: SafeFetchOptions,
): Promise<ValidatedJob> {
  const yc = matchYcCompany(lead, ycCompanies);
  if (!isSpecificJobUrl(lead.url)) {
    return { ...lead, ...yc, status: "invalid", reason: "Result is a generic careers page or listing index." };
  }

  try {
    const page = await safeFetch(lead.url, options);
    if (isBlockedJobHost(page.url)) {
      return { ...lead, ...yc, status: "invalid", reason: "Result redirected to a blocked job source." };
    }
    if (postingLooksExpired(page.body, page.url)) {
      return { ...lead, ...yc, url: page.url, status: "invalid", reason: "Posting is missing, closed, or expired." };
    }
    if (!isSpecificJobUrl(page.url) || !postingLooksLikeJob(page.body, lead.title)) {
      return {
        ...lead,
        ...yc,
        url: page.url,
        status: "invalid",
        reason: "Page is accessible but is not a specific job posting.",
      };
    }
    return {
      ...lead,
      ...yc,
      url: canonicalizeJobUrl(page.url),
      location: lead.location ?? extractLocation(page.body.slice(0, 4000)),
      status: "valid",
      reason: null,
    };
  } catch (error) {
    const reason =
      error instanceof UnsafeUrlError || error instanceof HttpError
        ? error.message
        : "Job posting could not be fetched.";
    return { ...lead, ...yc, status: "invalid", reason };
  }
}

function isBlockedJobHost(urlValue: string): boolean {
  if (isAggregatorHost(urlValue)) {
    return true;
  }
  const domain = canonicalDomain(urlValue);
  return Boolean(domain && [...JOB_BOARD_HOSTS].some((host) => domain === host || domain.endsWith(`.${host}`)));
}

function canonicalizeJobUrl(urlValue: string): string {
  try {
    const url = new URL(urlValue);
    url.hash = "";
    url.search = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return urlValue;
  }
}

function extractLocation(text: string): string | null {
  const remote = /\b(remote|united states|usa|us[- ]remote)\b/i.test(text);
  const dc = /\b(washington,?\s*d\.?c\.?|district of columbia|washington dc)\b/i.test(text);
  if (remote && dc) {
    return "US remote / Washington, DC";
  }
  if (dc) {
    return "Washington, DC";
  }
  if (remote) {
    return "Remote";
  }
  return null;
}

function companyFromAts(boardId: string | null): string | null {
  if (!boardId) {
    return null;
  }
  return boardId.replace(/[-_]+/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function companyFromHost(urlValue: string): string | null {
  const domain = canonicalDomain(urlValue);
  if (!domain || detectAts(urlValue)) {
    return null;
  }
  const token = domain.split(".")[0];
  return token ? token.replace(/[-_]+/g, " ") : null;
}

function stripCompanySuffix(value: string): string {
  return value.replace(/\b(careers?|jobs?|hiring)\b/gi, "").replace(/\s+/g, " ").trim();
}

function isGenericCompanyName(value: string): boolean {
  return /^(open roles|careers?|jobs?|hiring|apply|remote)$/i.test(value.trim());
}

function companyRelatedToBoard(companyName: string, boardId: string): boolean {
  const company = companyName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const board = boardId.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return Boolean(company && board && (company.includes(board) || board.includes(company) || board.startsWith(company) || company.startsWith(board)));
}

function normalizeCompanyName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
