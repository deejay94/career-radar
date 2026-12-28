import type { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import { canonicalDomain } from "./canonicalDomain.js";
import { detectAts, isAggregatorHost, looksLikeCareersUrl } from "./ats.js";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";
import type { StoredCompany } from "./importCompanies.js";

export const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
export const BRAVE_COST_PER_REQUEST_USD = 0.005;
export const DEFAULT_SEARCH_BUDGET = 40;
export const SEARCH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SearchResult = {
  title: string;
  url: string;
  description: string;
};

export type SearchClient = {
  provider: string;
  costPerRequestUsd: number;
  search: (query: string) => Promise<SearchResult[]>;
};

export type SearchUsage = {
  requests: number;
  cachedHits: number;
  estimatedCostUsd: number;
  budget: number;
  provider: string | null;
  skippedReason: string | null;
};

const braveResponseSchema = z
  .object({
    web: z
      .object({
        results: z
          .array(
            z
              .object({
                title: z.string().optional().nullable(),
                url: z.string().optional().nullable(),
                description: z.string().optional().nullable(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .optional(),
  })
  .passthrough();

export function searchBudgetFromEnv(value = process.env.SEARCH_API_BUDGET): number {
  const parsed = Number(value ?? DEFAULT_SEARCH_BUDGET);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SEARCH_BUDGET;
}

export function createBraveSearchClient(
  apiKey: string,
  options: SafeFetchOptions & { count?: number } = {},
): SearchClient {
  const count = Math.min(Math.max(options.count ?? 8, 1), 20);
  return {
    provider: "brave",
    costPerRequestUsd: BRAVE_COST_PER_REQUEST_USD,
    async search(query: string): Promise<SearchResult[]> {
      const url = new URL(BRAVE_SEARCH_URL);
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(count));
      url.searchParams.set("text_decorations", "false");
      const response = await safeFetch(url.toString(), {
        ...options,
        headers: {
          accept: "application/json",
          "X-Subscription-Token": apiKey,
        },
      });
      let payload: unknown;
      try {
        payload = JSON.parse(response.body) as unknown;
      } catch {
        throw new HttpError("Brave Search returned invalid JSON.");
      }
      const parsed = braveResponseSchema.safeParse(payload);
      if (!parsed.success) {
        throw new HttpError("Brave Search returned an unexpected payload.");
      }
      return (parsed.data.web?.results ?? [])
        .filter((result) => result.url)
        .map((result) => ({
          title: result.title?.trim() ?? "",
          url: result.url!.trim(),
          description: result.description?.trim() ?? "",
        }));
    },
  };
}

export function createSearchClientFromEnv(
  options: SafeFetchOptions & { count?: number } = {},
): SearchClient | null {
  const provider = (process.env.SEARCH_PROVIDER ?? "brave").trim().toLowerCase();
  if (provider !== "brave") {
    return null;
  }
  const apiKey = process.env.BRAVE_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }
  return createBraveSearchClient(apiKey, options);
}

export function buildCareersSearchQueries(company: StoredCompany): string[] {
  const domain = company.website ? canonicalDomain(company.website) : null;
  const queries: string[] = [];
  if (domain) {
    queries.push(`site:${domain} careers OR jobs OR "join us"`);
  }
  if (company.name.trim() && domain) {
    queries.push(`"${company.name.trim()}" careers ${domain}`);
  } else if (company.name.trim()) {
    queries.push(`"${company.name.trim()}" careers`);
  }
  return queries;
}

export function resultMatchesCompany(result: SearchResult, company: StoredCompany): boolean {
  if (isAggregatorHost(result.url)) {
    return false;
  }

  const companyDomain = company.website ? canonicalDomain(company.website) : null;
  const resultDomain = canonicalDomain(result.url);
  if (companyDomain && resultDomain && (resultDomain === companyDomain || resultDomain.endsWith(`.${companyDomain}`))) {
    return looksLikeCareersUrl(result.url) || Boolean(detectAts(result.url));
  }

  const ats = detectAts(result.url);
  if (!ats && !looksLikeCareersUrl(result.url)) {
    return false;
  }

  const haystack = `${result.title} ${result.description} ${result.url}`.toLowerCase();
  const name = company.name.trim().toLowerCase();
  const nameMatches = name.length >= 3 && haystack.includes(name);
  const domainMatches = Boolean(companyDomain && haystack.includes(companyDomain));
  return nameMatches || domainMatches;
}

export function readSearchCache(
  db: DatabaseSync,
  query: string,
  now: Date,
  ttlMs = SEARCH_CACHE_TTL_MS,
): SearchResult[] | null {
  const row = db
    .prepare("SELECT response_json, fetched_at FROM search_cache WHERE query = ?")
    .get(query) as { response_json: string; fetched_at: string } | undefined;
  if (!row) {
    return null;
  }
  if (now.getTime() - Date.parse(row.fetched_at) >= ttlMs) {
    return null;
  }
  try {
    return JSON.parse(row.response_json) as SearchResult[];
  } catch {
    return null;
  }
}

export function writeSearchCache(
  db: DatabaseSync,
  query: string,
  provider: string,
  results: SearchResult[],
  now: Date,
): void {
  db.prepare(
    `INSERT INTO search_cache (query, provider, response_json, fetched_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(query) DO UPDATE SET
       provider = excluded.provider,
       response_json = excluded.response_json,
       fetched_at = excluded.fetched_at`,
  ).run(query, provider, JSON.stringify(results), now.toISOString());
}

export function recordSearchUsage(
  db: DatabaseSync,
  provider: string,
  query: string,
  cached: boolean,
  estimatedCostUsd: number,
  now: Date,
): void {
  db.prepare(
    `INSERT INTO search_usage (provider, query, requested_at, cached, estimated_cost_usd)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(provider, query, now.toISOString(), cached ? 1 : 0, estimatedCostUsd);
}

export function summarizeSearchUsage(db: DatabaseSync, sinceIso: string): SearchUsage {
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN cached = 0 THEN 1 ELSE 0 END) AS requests,
         SUM(CASE WHEN cached = 1 THEN 1 ELSE 0 END) AS cached_hits,
         SUM(estimated_cost_usd) AS cost
       FROM search_usage
       WHERE requested_at >= ?`,
    )
    .get(sinceIso) as { requests: number | null; cached_hits: number | null; cost: number | null };
  return {
    requests: Number(row.requests ?? 0),
    cachedHits: Number(row.cached_hits ?? 0),
    estimatedCostUsd: Number(row.cost ?? 0),
    budget: searchBudgetFromEnv(),
    provider: process.env.SEARCH_PROVIDER ?? "brave",
    skippedReason: null,
  };
}
