import * as z from "zod";
import { canonicalDomain } from "./canonicalDomain.js";
import { safeFetch, type SafeFetchOptions } from "./http.js";
import type { CompanyInput } from "./importCompanies.js";

const NON_COMPANY_HOSTS = new Set([
  "ycombinator.com",
  "linkedin.com",
  "lnkd.in",
  "twitter.com",
  "x.com",
  "facebook.com",
  "instagram.com",
  "crunchbase.com",
  "bit.ly",
  "t.co",
]);

export const YC_OSS_HIRING_URL = "https://yc-oss.github.io/api/companies/hiring.json";
export const YC_OSS_ALL_URL = "https://yc-oss.github.io/api/companies/all.json";
const YC_OSS_MAX_BYTES = 5_000_000;

const ycCompanySchema = z
  .object({
    id: z.union([z.number(), z.string()]),
    name: z.string().trim().min(1),
    website: z.string().trim().optional().nullable(),
    batch: z.string().trim().optional().nullable(),
    industry: z.string().trim().optional().nullable(),
    team_size: z.number().int().nonnegative().optional().nullable(),
    all_locations: z.string().trim().optional().nullable(),
    isHiring: z.boolean().optional().nullable(),
    status: z.string().trim().optional().nullable(),
  })
  .passthrough();

export class YcOssError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YcOssError";
  }
}

export function parseYcOssCompanies(payload: unknown): CompanyInput[] {
  const parsed = z.array(ycCompanySchema).safeParse(payload);
  if (!parsed.success) {
    throw new YcOssError("YC OSS company list is invalid.");
  }

  return parsed.data.map((company) => ({
    sourceId: String(company.id),
    name: company.name,
    website: company.website?.trim() ? company.website.trim() : null,
    ycBatch: company.batch?.trim() ? company.batch.trim() : null,
    industry: company.industry?.trim() ? company.industry.trim() : null,
    teamSize: company.team_size ?? null,
    location: company.all_locations?.trim() ? company.all_locations.trim() : null,
    hiringHint: company.isHiring ?? null,
  }));
}

export function isOfficialCompanyWebsite(website: string | null | undefined): boolean {
  if (!website?.trim()) {
    return false;
  }
  const domain = canonicalDomain(website);
  if (!domain) {
    return false;
  }
  return ![...NON_COMPANY_HOSTS].some((host) => domain === host || domain.endsWith(`.${host}`));
}

export function selectHiringSample(companies: CompanyInput[], limit: number): CompanyInput[] {
  return companies
    .filter((company) => isOfficialCompanyWebsite(company.website))
    .sort((left, right) => (left.teamSize ?? Number.MAX_SAFE_INTEGER) - (right.teamSize ?? Number.MAX_SAFE_INTEGER))
    .slice(0, limit);
}

export async function fetchYcOssHiringCompanies(
  options: SafeFetchOptions = {},
): Promise<CompanyInput[]> {
  const response = await safeFetch(YC_OSS_HIRING_URL, {
    ...options,
    maxBytes: options.maxBytes ?? YC_OSS_MAX_BYTES,
  });

  let payload: unknown;
  try {
    payload = JSON.parse(response.body) as unknown;
  } catch {
    throw new YcOssError("YC OSS hiring list is not valid JSON.");
  }

  const raw = z.array(ycCompanySchema).safeParse(payload);
  if (!raw.success) {
    throw new YcOssError("YC OSS hiring list is invalid.");
  }

  const active = raw.data.filter((company) => (company.status ?? "Active") === "Active");
  return parseYcOssCompanies(active);
}
