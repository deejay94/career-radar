export const DEFAULT_JOB_TITLES = [
  "Forward Deployed Engineer",
  "Forward Deployed Software Engineer",
  "Product Engineer",
  "Product Software Engineer",
  "AI Product Engineer",
  "Applied AI Engineer",
  "AI Software Engineer",
  "AI Engineer",
  "Founding Engineer",
  "AI Engineering Intern",
  "AI Engineering Contractor",
] as const;

export const DEFAULT_LOCATION_CLAUSE =
  '(remote OR "Washington, DC" OR "Washington DC" OR "District of Columbia" OR "Washington DC metro")';

export type DiscoveryConfig = {
  titles: string[];
  locationClause: string;
  employmentTypes: Array<"full-time" | "contract" | "internship">;
  searchBudget: number;
  queryLimit: number;
  searchResultCount: number;
  companyFirstEnabled: boolean;
  prioritizeUsRemoteAndDc: boolean;
  startupJobsEnabled: boolean;
  startupJobsRequestBudget: number;
  braveSearchSupplemental: boolean;
  wellfoundEnabled: boolean;
  hackerNewsEnabled: boolean;
  hackerNewsVerifyAts: boolean;
};

export function loadDiscoveryConfig(env: NodeJS.ProcessEnv = process.env): DiscoveryConfig {
  return {
    titles: splitList(env.JOB_SEARCH_TITLES) ?? [...DEFAULT_JOB_TITLES],
    locationClause: env.JOB_SEARCH_LOCATION_CLAUSE?.trim() || DEFAULT_LOCATION_CLAUSE,
    employmentTypes: parseEmploymentTypes(env.JOB_SEARCH_EMPLOYMENT_TYPES),
    searchBudget: parseNonNegativeInt(env.JOB_SEARCH_BUDGET, 20),
    queryLimit: parseNonNegativeInt(env.JOB_SEARCH_QUERY_LIMIT, 32),
    searchResultCount: Math.min(Math.max(parseNonNegativeInt(env.JOB_SEARCH_RESULT_COUNT, 20), 1), 20),
    companyFirstEnabled: parseBoolean(env.COMPANY_FIRST_ENABLED, false),
    prioritizeUsRemoteAndDc: parseBoolean(env.JOB_SEARCH_PRIORITIZE_US_REMOTE_DC, true),
    startupJobsEnabled: parseBoolean(env.STARTUP_JOBS_ENABLED, true),
    startupJobsRequestBudget: parseNonNegativeInt(env.STARTUP_JOBS_REQUEST_BUDGET, 40),
    braveSearchSupplemental: parseBoolean(env.BRAVE_SEARCH_SUPPLEMENTAL, false),
    wellfoundEnabled: parseBoolean(env.WELLFOUND_ENABLED, false),
    hackerNewsEnabled: parseBoolean(env.HACKER_NEWS_ENABLED, true),
    hackerNewsVerifyAts: parseBoolean(env.HACKER_NEWS_VERIFY_ATS, true),
  };
}

function splitList(value: string | undefined): string[] | null {
  if (!value?.trim()) {
    return null;
  }
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

function parseEmploymentTypes(value: string | undefined): Array<"full-time" | "contract" | "internship"> {
  const items = splitList(value) ?? ["full-time", "contract", "internship"];
  const allowed = new Set(["full-time", "contract", "internship"]);
  const parsed = items.filter((item): item is "full-time" | "contract" | "internship" => allowed.has(item));
  return parsed.length > 0 ? parsed : ["full-time", "contract", "internship"];
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value.trim() === "") {
    return fallback;
  }
  return /^(1|true|yes|on)$/i.test(value.trim());
}
