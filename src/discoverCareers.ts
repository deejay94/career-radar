import type { DatabaseSync } from "node:sqlite";
import {
  detectAts,
  extractLinks,
  isAggregatorHost,
  isCareersHostUrl,
  isKnownJobBoardUrl,
  looksLikeCareersUrl,
  pageLooksInvalid,
  pageLooksLikeCareers,
  textMentionsCompany,
} from "./ats.js";
import { canonicalDomain } from "./canonicalDomain.js";
import { rowId } from "./db.js";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";
import type { StoredCompany } from "./importCompanies.js";
import { UnsafeUrlError } from "./safeUrl.js";
import {
  buildCareersSearchQueries,
  createSearchClientFromEnv,
  readSearchCache,
  recordSearchUsage,
  resultMatchesCompany,
  searchBudgetFromEnv,
  writeSearchCache,
  type SearchClient,
  type SearchUsage,
} from "./searchApi.js";

export const CAREERS_PATHS = ["/careers", "/jobs", "/join", "/about/careers", "/company/careers"];
export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type DiscoveryStatus = "resolved" | "unresolved" | "failed";
export type DiscoveryMethod = "website" | "search" | "cache";

export type CareerSource = {
  companyId: number;
  companyName: string;
  website: string | null;
  careersUrl: string | null;
  provider: string | null;
  boardId: string | null;
  status: DiscoveryStatus;
  lastChecked: string;
  error: string | null;
  cached: boolean;
  discoveryMethod: string | null;
};

export type DiscoverOptions = SafeFetchOptions & {
  now?: Date;
  refresh?: boolean;
  cacheTtlMs?: number;
  searchClient?: SearchClient | null;
  searchBudget?: number;
  searchUsage?: SearchUsage;
  searchQueryOffset?: number;
  searchQueryLimit?: number;
  deferSearchMark?: boolean;
};

type FoundCareers = {
  careersUrl: string;
  provider: string | null;
  boardId: string | null;
};

export async function discoverCareerSources(
  db: DatabaseSync,
  companies: StoredCompany[],
  options: DiscoverOptions = {},
): Promise<CareerSource[]> {
  const searchUsage = options.searchUsage ?? emptySearchUsage(options);
  const results: CareerSource[] = [];
  for (const company of companies) {
    results.push(
      await discoverCareerSource(db, company, {
        ...options,
        searchUsage,
        searchQueryOffset: 0,
        searchQueryLimit: 1,
        deferSearchMark: true,
      }),
    );
  }

  for (let index = 0; index < companies.length; index += 1) {
    const company = companies[index];
    const current = results[index];
    if (!company || !current || current.cached || current.status === "resolved") {
      continue;
    }
    if (searchUsage.requests >= searchUsage.budget) {
      searchUsage.skippedReason = "Search API budget reached.";
      break;
    }
    results[index] = await continueCareerSearch(db, company, current, {
      ...options,
      searchUsage,
      searchQueryOffset: 1,
    });
  }

  const now = options.now ?? new Date();
  for (const result of results) {
    if (!result.cached) {
      markSearched(db, result.companyId, now);
    }
  }

  return results;
}

export async function discoverCareerSource(
  db: DatabaseSync,
  company: StoredCompany,
  options: DiscoverOptions = {},
): Promise<CareerSource> {
  const now = options.now ?? new Date();
  const cached = readCareerSource(db, company.id);
  if (
    cached &&
    !options.refresh &&
    cached.status === "resolved" &&
    now.getTime() - Date.parse(cached.lastChecked) < (options.cacheTtlMs ?? CACHE_TTL_MS)
  ) {
    return {
      ...cached,
      companyName: company.name,
      website: company.website,
      cached: true,
      discoveryMethod: cached.discoveryMethod ?? "cache",
    };
  }

  const discovered = await resolveCompanyCareers(db, company, options);
  writeCareerSource(db, discovered.source);
  if (discovered.searchAttempted && !options.deferSearchMark) {
    markSearched(db, company.id, now);
  }
  return { ...discovered.source, cached: false };
}

async function continueCareerSearch(
  db: DatabaseSync,
  company: StoredCompany,
  current: CareerSource,
  options: DiscoverOptions,
): Promise<CareerSource> {
  const search = await discoverFromSearch(db, company, options);
  if (!search.found) {
    return current;
  }
  const resolved = resolvedResult(
    company,
    search.found,
    (options.now ?? new Date()).toISOString(),
    "search",
  );
  writeCareerSource(db, resolved);
  return { ...resolved, cached: false };
}

async function resolveCompanyCareers(
  db: DatabaseSync,
  company: StoredCompany,
  options: DiscoverOptions,
): Promise<{ source: Omit<CareerSource, "cached">; searchAttempted: boolean }> {
  const checkedAt = (options.now ?? new Date()).toISOString();
  if (!company.website) {
    return {
      source: emptyResult(company, "unresolved", checkedAt, "Company website is missing."),
      searchAttempted: false,
    };
  }

  try {
    const websiteFound = await discoverFromWebsite(company, options);
    if (websiteFound) {
      return {
        source: resolvedResult(company, websiteFound.found, checkedAt, websiteFound.method),
        searchAttempted: false,
      };
    }

    const search = await discoverFromSearch(db, company, options);
    if (search.found) {
      return {
        source: resolvedResult(company, search.found, checkedAt, "search"),
        searchAttempted: search.attempted,
      };
    }

    return {
      source: emptyResult(company, "unresolved", checkedAt, "No careers page or ATS board was found."),
      searchAttempted: search.attempted,
    };
  } catch (error) {
    const message =
      error instanceof UnsafeUrlError || error instanceof HttpError
        ? error.message
        : "Careers discovery failed.";
    const search = await discoverFromSearch(db, company, options);
    if (search.found) {
      return {
        source: resolvedResult(company, search.found, checkedAt, "search"),
        searchAttempted: search.attempted,
      };
    }
    return {
      source: emptyResult(company, "failed", checkedAt, message),
      searchAttempted: search.attempted,
    };
  }
}

async function discoverFromWebsite(
  company: StoredCompany,
  options: DiscoverOptions,
): Promise<{ found: FoundCareers; method: DiscoveryMethod } | null> {
  const homepage = await safeFetch(company.website!, options);
  if (isAggregatorHost(homepage.url)) {
    return null;
  }

  const discoveryWebsite = belongsToCompany(homepage.url, company.website!)
    ? company.website!
    : homepage.url;
  const fromHomepage = inspectPage(homepage.url, homepage.body, discoveryWebsite);
  if (fromHomepage?.provider) {
    const validated = await validateCandidate(fromHomepage.careersUrl, discoveryWebsite, options, {
      linkedFromHomepage: true,
    });
    if (validated) {
      return { found: validated, method: "website" };
    }
  }

  const linkedCareers = new Set(homepageCareersLinks(homepage.url, homepage.body, discoveryWebsite));
  const candidatePages = careersCandidates(homepage.url, homepage.body, discoveryWebsite);
  if (fromHomepage?.careersUrl) {
    candidatePages.unshift(fromHomepage.careersUrl);
    linkedCareers.add(fromHomepage.careersUrl);
  }

  let fallback: FoundCareers | null = null;

  for (const candidate of [...new Set(candidatePages)]) {
    const validated = await validateCandidate(candidate, discoveryWebsite, options, {
      linkedFromHomepage: linkedCareers.has(candidate),
    });
    if (!validated) {
      continue;
    }
    if (validated.provider) {
      return { found: validated, method: "website" };
    }
    fallback = preferFound(fallback, validated);
  }

  return fallback ? { found: fallback, method: "website" } : null;
}

async function discoverFromSearch(
  db: DatabaseSync,
  company: StoredCompany,
  options: DiscoverOptions,
): Promise<{ found: FoundCareers | null; attempted: boolean }> {
  const client = options.searchClient === undefined ? createSearchClientFromEnv(options) : options.searchClient;
  if (!client) {
    return { found: null, attempted: false };
  }

  const now = options.now ?? new Date();
  const previous = readCareerSource(db, company.id);
  if (
    previous?.lastSearched &&
    !options.refresh &&
    now.getTime() - Date.parse(previous.lastSearched) < (options.cacheTtlMs ?? CACHE_TTL_MS)
  ) {
    return { found: null, attempted: false };
  }

  const usage = options.searchUsage ?? emptySearchUsage(options);
  const budget = options.searchBudget ?? usage.budget;
  const discoveryWebsite = company.website!;

  const queries = buildCareersSearchQueries(company).slice(
    options.searchQueryOffset ?? 0,
    (options.searchQueryOffset ?? 0) + (options.searchQueryLimit ?? Number.POSITIVE_INFINITY),
  );

  for (const query of queries) {
    if (usage.requests >= budget) {
      usage.skippedReason = "Search API budget reached.";
      break;
    }

    const cachedResults = options.refresh
      ? null
      : readSearchCache(db, query, now, options.cacheTtlMs ?? CACHE_TTL_MS);
    let results = cachedResults;
    if (results) {
      usage.cachedHits += 1;
      recordSearchUsage(db, client.provider, query, true, 0, now);
    } else {
      results = await client.search(query);
      usage.requests += 1;
      usage.estimatedCostUsd += client.costPerRequestUsd;
      usage.provider = client.provider;
      writeSearchCache(db, query, client.provider, results, now);
      recordSearchUsage(db, client.provider, query, false, client.costPerRequestUsd, now);
    }

    for (const result of results) {
      if (!resultMatchesCompany(result, company)) {
        continue;
      }
      const validated = await validateCandidate(result.url, discoveryWebsite, options, {
        linkedFromHomepage: false,
        allowOffsiteBoard: true,
        companyName: company.name,
      });
      if (validated) {
        return { found: validated, attempted: true };
      }
    }
  }

  return { found: null, attempted: true };
}

async function validateCandidate(
  candidate: string,
  companyWebsite: string,
  options: DiscoverOptions,
  flags: { linkedFromHomepage: boolean; allowOffsiteBoard?: boolean; companyName?: string },
): Promise<FoundCareers | null> {
  if (isAggregatorHost(candidate)) {
    return null;
  }
  if (!isOfficialCareersDestination(candidate, companyWebsite) && !flags.allowOffsiteBoard) {
    return null;
  }
  if (
    flags.allowOffsiteBoard &&
    !isOfficialCareersDestination(candidate, companyWebsite) &&
    !looksLikeCareersUrl(candidate) &&
    !detectAts(candidate)
  ) {
    return null;
  }

  try {
    const page = await safeFetch(candidate, options);
    if (isAggregatorHost(page.url)) {
      return null;
    }
    const found = inspectPage(page.url, page.body, companyWebsite);
    if (found?.provider) {
      if (!flags.companyName) {
        return found;
      }
      try {
        const boardPage = await safeFetch(found.careersUrl, options);
        return identityMatches(found, boardPage.url, boardPage.body, companyWebsite, flags.companyName)
          ? found
          : null;
      } catch (error) {
        if (error instanceof UnsafeUrlError || error instanceof HttpError) {
          return null;
        }
        throw error;
      }
    }
    if (!isHtmlResponse(page.contentType, page.body) || pageLooksInvalid(page.body, page.url)) {
      return null;
    }
    const accepted = acceptedCareersUrl(
      page.url,
      page.body,
      companyWebsite,
      found?.careersUrl ?? null,
      flags.linkedFromHomepage,
    );
    if (!accepted) {
      return null;
    }
    const resolved = inspectPage(accepted, page.body, companyWebsite) ?? {
      careersUrl: accepted,
      provider: null,
      boardId: null,
    };
    return identityMatches(resolved, page.url, page.body, companyWebsite, flags.companyName) ? resolved : null;
  } catch (error) {
    if (error instanceof UnsafeUrlError || error instanceof HttpError) {
      return null;
    }
    throw error;
  }
}

function identityMatches(
  found: FoundCareers,
  pageUrl: string,
  html: string,
  companyWebsite: string,
  companyName?: string,
): boolean {
  if (!companyName) {
    return true;
  }
  if (belongsToCompany(found.careersUrl, companyWebsite) || belongsToCompany(pageUrl, companyWebsite)) {
    return true;
  }
  const board = found.boardId?.toLowerCase() ?? "";
  const nameSlug = companyName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const domainToken = canonicalDomain(companyWebsite)?.split(".")[0] ?? "";
  if (board && (board.includes(nameSlug) || nameSlug.includes(board) || (domainToken.length >= 4 && board.includes(domainToken)))) {
    return true;
  }
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "";
  if (found.provider) {
    return textMentionsCompany(`${pageUrl} ${title}`, companyName, companyWebsite);
  }
  return textMentionsCompany(`${pageUrl} ${title} ${html.slice(0, 4000)}`, companyName, companyWebsite);
}

function belongsToCompany(link: string, companyWebsite: string): boolean {
  const companyDomain = canonicalDomain(companyWebsite);
  const linkDomain = canonicalDomain(link);
  if (!companyDomain || !linkDomain) {
    return false;
  }
  return linkDomain === companyDomain || linkDomain.endsWith(`.${companyDomain}`);
}

function isOfficialCareersDestination(link: string, companyWebsite: string): boolean {
  if (isAggregatorHost(link)) {
    return false;
  }
  return belongsToCompany(link, companyWebsite) || Boolean(detectAts(link)) || isKnownJobBoardUrl(link);
}

function homepageCareersLinks(pageUrl: string, html: string, companyWebsite: string): string[] {
  return extractLinks(html, pageUrl).filter(
    (link) => looksLikeCareersUrl(link) && isOfficialCareersDestination(link, companyWebsite),
  );
}

function acceptedCareersUrl(
  pageUrl: string,
  html: string,
  companyWebsite: string,
  foundCareersUrl: string | null,
  linkedFromHomepage: boolean,
): string | null {
  const pageCareersUrl =
    looksLikeCareersUrl(pageUrl) &&
    (hasSpecificCareersPath(pageUrl) || isCareersHostUrl(pageUrl) || Boolean(detectAts(pageUrl)))
      ? pageUrl
      : null;
  const candidate = moreSpecificCareersUrl(foundCareersUrl, pageCareersUrl);
  if (!candidate || (!isOfficialCareersDestination(candidate, companyWebsite) && !detectAts(candidate))) {
    if (!candidate || !looksLikeCareersUrl(candidate) || isAggregatorHost(candidate)) {
      return null;
    }
  }
  if (
    linkedFromHomepage ||
    detectAts(candidate) ||
    isKnownJobBoardUrl(candidate) ||
    pageLooksLikeCareers(html)
  ) {
    return candidate;
  }
  return null;
}

function hasSpecificCareersPath(urlValue: string): boolean {
  try {
    return new URL(urlValue).pathname.replace(/\/+$/, "").length > 0;
  } catch {
    return false;
  }
}

function moreSpecificCareersUrl(current: string | null, next: string | null): string | null {
  if (!current) {
    return next;
  }
  if (!next) {
    return current;
  }
  if (detectAts(next) && !detectAts(current)) {
    return next;
  }
  const currentPath = hasSpecificCareersPath(current);
  const nextPath = hasSpecificCareersPath(next);
  if (nextPath && !currentPath) {
    return next;
  }
  return current;
}

function preferFound(current: FoundCareers | null, next: FoundCareers): FoundCareers {
  if (!current) {
    return next;
  }
  if (next.provider && !current.provider) {
    return next;
  }
  const chosen = moreSpecificCareersUrl(current.careersUrl, next.careersUrl);
  return chosen === next.careersUrl ? next : current;
}

function isHtmlResponse(contentType: string, body: string): boolean {
  const type = contentType.toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml")) {
    return true;
  }
  if (type.includes("json") || type.includes("javascript") || type.includes("image/")) {
    return false;
  }
  return /<html|<a\s/i.test(body);
}

function inspectPage(pageUrl: string, html: string, companyWebsite: string): FoundCareers | null {
  const pageAts = detectAts(pageUrl);
  if (pageAts) {
    return { careersUrl: pageAts.careersUrl, provider: pageAts.provider, boardId: pageAts.boardId };
  }

  for (const link of extractLinks(html, pageUrl)) {
    const ats = detectAts(link);
    if (ats) {
      return { careersUrl: ats.careersUrl, provider: ats.provider, boardId: ats.boardId };
    }
  }

  if (
    looksLikeCareersUrl(pageUrl) &&
    isOfficialCareersDestination(pageUrl, companyWebsite) &&
    (hasSpecificCareersPath(pageUrl) || isCareersHostUrl(pageUrl) || Boolean(detectAts(pageUrl)))
  ) {
    return { careersUrl: pageUrl, provider: null, boardId: null };
  }

  for (const link of extractLinks(html, pageUrl)) {
    if (
      looksLikeCareersUrl(link) &&
      isOfficialCareersDestination(link, companyWebsite) &&
      (hasSpecificCareersPath(link) || belongsToCompany(link, companyWebsite) || Boolean(detectAts(link)))
    ) {
      return { careersUrl: link, provider: null, boardId: null };
    }
  }

  return null;
}

function careersCandidates(pageUrl: string, html: string, companyWebsite: string): string[] {
  const candidates = new Set<string>();
  const origin = new URL(belongsToCompany(pageUrl, companyWebsite) ? pageUrl : companyWebsite).origin;
  for (const path of CAREERS_PATHS) {
    candidates.add(new URL(path, origin).toString());
  }

  for (const link of homepageCareersLinks(pageUrl, html, companyWebsite)) {
    candidates.add(link);
  }

  return [...candidates];
}

function resolvedResult(
  company: StoredCompany,
  found: FoundCareers,
  checkedAt: string,
  method: DiscoveryMethod,
): Omit<CareerSource, "cached"> {
  return {
    companyId: company.id,
    companyName: company.name,
    website: company.website,
    careersUrl: found.careersUrl,
    provider: found.provider,
    boardId: found.boardId,
    status: "resolved",
    lastChecked: checkedAt,
    error: null,
    discoveryMethod: method,
  };
}

function emptyResult(
  company: StoredCompany,
  status: DiscoveryStatus,
  checkedAt: string,
  error: string,
): Omit<CareerSource, "cached"> {
  return {
    companyId: company.id,
    companyName: company.name,
    website: company.website,
    careersUrl: null,
    provider: null,
    boardId: null,
    status,
    lastChecked: checkedAt,
    error,
    discoveryMethod: null,
  };
}

function writeCareerSource(db: DatabaseSync, source: Omit<CareerSource, "cached">): void {
  db.prepare(
    `INSERT INTO career_sources (
       company_id, careers_url, provider, board_id, discovery_status, last_checked, error, discovery_method
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_id) DO UPDATE SET
       careers_url = excluded.careers_url,
       provider = excluded.provider,
       board_id = excluded.board_id,
       discovery_status = excluded.discovery_status,
       last_checked = excluded.last_checked,
       error = excluded.error,
       discovery_method = excluded.discovery_method`,
  ).run(
    source.companyId,
    source.careersUrl,
    source.provider,
    source.boardId,
    source.status,
    source.lastChecked,
    source.error,
    source.discoveryMethod,
  );
}

function markSearched(db: DatabaseSync, companyId: number, now: Date): void {
  db.prepare("UPDATE career_sources SET last_searched = ? WHERE company_id = ?").run(
    now.toISOString(),
    companyId,
  );
}

export function readCareerSource(
  db: DatabaseSync,
  companyId: number,
): (Omit<CareerSource, "companyName" | "website" | "cached"> & { lastSearched: string | null }) | null {
  const row = db
    .prepare(
      `SELECT company_id, careers_url, provider, board_id, discovery_status, last_checked, error,
              discovery_method, last_searched
       FROM career_sources WHERE company_id = ?`,
    )
    .get(companyId) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    companyId: rowId(row.company_id as number, "Company id is invalid."),
    careersUrl: row.careers_url == null ? null : String(row.careers_url),
    provider: row.provider == null ? null : String(row.provider),
    boardId: row.board_id == null ? null : String(row.board_id),
    status: String(row.discovery_status) as DiscoveryStatus,
    lastChecked: String(row.last_checked),
    error: row.error == null ? null : String(row.error),
    discoveryMethod: row.discovery_method == null ? null : String(row.discovery_method),
    lastSearched: row.last_searched == null ? null : String(row.last_searched),
  };
}

export function listCareerSources(db: DatabaseSync): CareerSource[] {
  const rows = db
    .prepare(
      `SELECT c.id AS company_id, c.name, c.website, s.careers_url, s.provider, s.board_id,
              s.discovery_status, s.last_checked, s.error, s.discovery_method
       FROM companies c
       LEFT JOIN career_sources s ON s.company_id = c.id
       ORDER BY c.name`,
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    companyId: rowId(row.company_id as number, "Company id is invalid."),
    companyName: String(row.name),
    website: row.website == null ? null : String(row.website),
    careersUrl: row.careers_url == null ? null : String(row.careers_url),
    provider: row.provider == null ? null : String(row.provider),
    boardId: row.board_id == null ? null : String(row.board_id),
    status: (row.discovery_status == null ? "unresolved" : String(row.discovery_status)) as DiscoveryStatus,
    lastChecked: row.last_checked == null ? "" : String(row.last_checked),
    error: row.error == null ? null : String(row.error),
    cached: false,
    discoveryMethod: row.discovery_method == null ? null : String(row.discovery_method),
  }));
}

function emptySearchUsage(options: DiscoverOptions): SearchUsage {
  return {
    requests: 0,
    cachedHits: 0,
    estimatedCostUsd: 0,
    budget: options.searchBudget ?? searchBudgetFromEnv(),
    provider: options.searchClient?.provider ?? process.env.SEARCH_PROVIDER ?? "brave",
    skippedReason: options.searchClient === null || (!options.searchClient && !process.env.BRAVE_API_KEY)
      ? "Search API key is not configured."
      : null,
  };
}
