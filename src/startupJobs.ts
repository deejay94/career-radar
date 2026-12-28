import * as z from "zod";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";
import { htmlToText } from "./normalizeJob.js";
import { isRelevantEngineeringJob } from "./roleRelevance.js";
import type { RetrievedJob } from "./retrieveJob.js";

export { isRelevantEngineeringJob };

export const STARTUP_JOBS_API_BASE = "https://api.startup.jobs";
export const STARTUP_JOBS_HOMEPAGE = "https://startup.jobs";
export const STARTUP_JOBS_SOURCE_NAME = "Startup Jobs";
export const STARTUP_JOBS_PROVIDER = "startup-jobs";
export const STARTUP_JOBS_RATE_LIMIT_PER_MINUTE = 20;
export const STARTUP_JOBS_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export const STARTUP_JOBS_ATTRIBUTION =
  "Source: Startup Jobs (https://startup.jobs). Applications go through the Startup Jobs listing.";

const locationSchema = z
  .object({
    city: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    country: z.string().nullable().optional(),
    country_code: z.string().nullable().optional(),
  })
  .passthrough();

const companySchema = z
  .object({
    name: z.string().trim().min(1),
    slug: z.string().trim().min(1),
    url: z.string().trim().min(1),
    website_url: z.string().nullable().optional(),
    logo_url: z.string().nullable().optional(),
    active_jobs_count: z.number().optional(),
  })
  .passthrough();

const roleSchema = z
  .object({
    title: z.string().optional(),
    slug: z.string().optional(),
    parent_slug: z.string().nullable().optional(),
    url: z.string().optional(),
  })
  .passthrough();

export const startupJobSchema = z
  .object({
    id: z.union([z.number(), z.string()]),
    title: z.string().trim().min(1),
    url: z.string().trim().min(1),
    published_at: z.string().optional(),
    employment_type: z.string().nullable().optional(),
    workplace_type: z.string().nullable().optional(),
    location: locationSchema.nullable().optional(),
    roles: z.array(roleSchema).optional(),
    salary: z.string().nullable().optional(),
    company: companySchema,
    description_html: z.string().optional(),
  })
  .passthrough();

const jobsPageSchema = z
  .object({
    data: z.array(startupJobSchema),
    total_count: z.number().optional(),
    has_more: z.boolean().optional(),
    next_cursor: z.union([z.number(), z.string(), z.null()]).optional(),
    notices: z.array(z.string()).optional(),
  })
  .passthrough();

const jobResponseSchema = z
  .object({
    data: startupJobSchema,
  })
  .passthrough();

const rolesResponseSchema = z
  .object({
    data: z.array(roleSchema),
  })
  .passthrough();

export type StartupJob = z.infer<typeof startupJobSchema>;
export type StartupJobsPage = z.infer<typeof jobsPageSchema>;
export type StartupRole = z.infer<typeof roleSchema>;

export type StartupJobsQuery = {
  q?: string;
  role?: string;
  country?: string;
  workplaceType?: "remote" | "hybrid" | "on-site";
  employmentType?: "full-time" | "part-time" | "internship" | "contractor";
  limit?: number;
  startingAfter?: string | number;
};

export type StartupJobsClientOptions = SafeFetchOptions & {
  apiKey: string;
  minIntervalMs?: number;
};

export class StartupJobsError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "StartupJobsError";
    this.status = status;
  }
}

export function startupJobsApiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.STARTUP_JOBS_API_KEY?.trim();
  return key ? key : null;
}

export function createStartupJobsClient(options: StartupJobsClientOptions) {
  const minIntervalMs = options.minIntervalMs ?? (options.fetchImpl ? 0 : 3100);
  let lastRequestAt = 0;
  let requests = 0;

  async function request(path: string): Promise<string> {
    if (minIntervalMs > 0 && lastRequestAt > 0) {
      const wait = minIntervalMs - (Date.now() - lastRequestAt);
      if (wait > 0) {
        await sleep(wait);
      }
    }
    lastRequestAt = Date.now();
    requests += 1;
    try {
      const response = await safeFetch(`${STARTUP_JOBS_API_BASE}${path}`, {
        ...options,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${options.apiKey}`,
          ...options.headers,
        },
      });
      return response.body;
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 401) {
          throw new StartupJobsError("Startup.jobs API key is missing or invalid.", 401);
        }
        if (error.status === 429) {
          throw new StartupJobsError("Startup.jobs API rate limit exceeded.", 429);
        }
        throw new StartupJobsError(error.message, error.status);
      }
      throw error;
    }
  }

  return {
    get requests() {
      return requests;
    },
    async listJobs(query: StartupJobsQuery = {}): Promise<StartupJobsPage> {
      const url = new URL("/v1/jobs", STARTUP_JOBS_API_BASE);
      if (query.q) url.searchParams.set("q", query.q);
      if (query.role) url.searchParams.set("role", query.role);
      if (query.country) url.searchParams.set("country", query.country);
      if (query.workplaceType) url.searchParams.set("workplace_type", query.workplaceType);
      if (query.employmentType) url.searchParams.set("employment_type", query.employmentType);
      url.searchParams.set("limit", String(Math.min(Math.max(query.limit ?? 50, 1), 50)));
      if (query.startingAfter != null) {
        url.searchParams.set("starting_after", String(query.startingAfter));
      }
      return parseJobsPage(await request(`${url.pathname}${url.search}`));
    },
    async getJob(id: string): Promise<StartupJob> {
      return parseJobResponse(await request(`/v1/jobs/${encodeURIComponent(id)}`));
    },
    async listRoles(): Promise<StartupRole[]> {
      return parseRoles(await request("/v1/roles"));
    },
  };
}

export function parseJobsPage(body: string): StartupJobsPage {
  const parsed = jobsPageSchema.safeParse(parseJson(body));
  if (!parsed.success) {
    throw new StartupJobsError("Startup.jobs jobs response was malformed.");
  }
  return parsed.data;
}

export function parseJobResponse(body: string): StartupJob {
  const parsed = jobResponseSchema.safeParse(parseJson(body));
  if (!parsed.success) {
    throw new StartupJobsError("Startup.jobs job response was malformed.");
  }
  return parsed.data.data;
}

export function parseRoles(body: string): StartupRole[] {
  const parsed = rolesResponseSchema.safeParse(parseJson(body));
  if (!parsed.success) {
    throw new StartupJobsError("Startup.jobs roles response was malformed.");
  }
  return parsed.data.data;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new StartupJobsError("Startup.jobs response was not valid JSON.");
  }
}

export function startupJobToRetrieved(job: StartupJob): RetrievedJob {
  const listingUrl = canonicalizeStartupJobsUrl(job.url);
  const description = preserveStartupJobsDescription(job.description_html ?? "");
  return {
    companyName: job.company.name,
    title: job.title,
    description: description.text,
    location: formatStartupJobsLocation(job),
    workplaceType: job.workplace_type ?? null,
    employmentType: job.employment_type ?? null,
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    salaryInterval: null,
    salaryText: job.salary?.trim() || null,
    applicationUrl: listingUrl,
    sourceUrl: listingUrl,
    canonicalUrl: listingUrl,
    provider: STARTUP_JOBS_PROVIDER,
    boardId: job.company.slug,
    externalId: String(job.id),
    careersUrl: null,
    postingStatus: "open",
    retrievalError: null,
    sourceName: STARTUP_JOBS_SOURCE_NAME,
    attribution: description.attribution ?? STARTUP_JOBS_ATTRIBUTION,
    companyStage: null,
    companySize: null,
    companyWebsite: job.company.website_url?.trim() || null,
  };
}

export function preserveStartupJobsDescription(html: string): { text: string | null; attribution: string | null } {
  const attribution = extractStartupJobsAttribution(html);
  const text = html.trim() ? htmlToText(html) : "";
  if (!text && !attribution) {
    return { text: null, attribution: null };
  }
  if (attribution && !text.toLowerCase().includes(attribution.toLowerCase())) {
    return { text: `${text} ${attribution}`.trim(), attribution };
  }
  return { text: text || attribution, attribution };
}

export function extractStartupJobsAttribution(html: string): string | null {
  const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)];
  for (let index = paragraphs.length - 1; index >= 0; index -= 1) {
    const inner = paragraphs[index]?.[1] ?? "";
    if (/startup\.jobs/i.test(inner)) {
      const text = htmlToText(inner);
      return text || null;
    }
  }
  return /startup\.jobs/i.test(html) ? STARTUP_JOBS_ATTRIBUTION : null;
}

export function formatStartupJobsLocation(job: StartupJob): string | null {
  const parts = [job.location?.city, job.location?.state, job.location?.country]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part));
  if (job.workplace_type === "remote") {
    parts.unshift("Remote");
  } else if (job.workplace_type === "hybrid") {
    parts.unshift("Hybrid");
  } else if (job.workplace_type === "on-site") {
    parts.unshift("On-site");
  }
  return parts.length > 0 ? [...new Set(parts)].join(", ") : job.workplace_type ?? null;
}

function canonicalizeStartupJobsUrl(urlValue: string): string {
  try {
    const url = new URL(urlValue);
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return urlValue;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
