import * as z from "zod";
import { getCandidateProfile } from "./getCandidateProfile.js";
import { JobDashboard, type IncomingJob } from "./jobDashboard.js";

const jobicyJobSchema = z.object({
  id: z.union([z.string(), z.number()]),
  url: z.string().min(1),
  jobTitle: z.string().min(1),
  companyName: z.string().min(1),
  jobGeo: z.string().optional().default(""),
  jobExcerpt: z.string().optional().default(""),
  pubDate: z.string().min(1),
  salaryMin: z.union([z.number(), z.string(), z.null()]).optional(),
  salaryMax: z.union([z.number(), z.string(), z.null()]).optional(),
  salaryCurrency: z.string().nullable().optional(),
  salaryPeriod: z.string().nullable().optional(),
});

const jobicyResponseSchema = z.object({
  jobs: z.array(jobicyJobSchema).optional().default([]),
});

export const JOBICY_URLS = [
  "https://jobicy.com/api/v2/remote-jobs?count=100&tag=engineer",
  "https://jobicy.com/api/v2/remote-jobs?count=50&tag=advocate",
  "https://jobicy.com/api/v2/remote-jobs?count=50&tag=devrel",
];

export const REMOTIVE_URL = "https://remotive.com/api/remote-jobs";
const REMOTIVE_CACHE_MS = 6 * 60 * 60 * 1000;

const remotiveJobSchema = z.object({
  id: z.union([z.string(), z.number()]),
  url: z.string().min(1),
  title: z.string().min(1),
  company_name: z.string().min(1),
  candidate_required_location: z.string().optional().default(""),
  publication_date: z.string().min(1),
  salary: z.string().optional().default(""),
});

const remotiveResponseSchema = z.object({
  jobs: z.array(remotiveJobSchema).optional().default([]),
});

let remotiveCache: { fetchedAt: number; jobs: IncomingJob[] } | null = null;

export function parseJobicyJobs(payload: unknown): IncomingJob[] {
  const parsed = jobicyResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Jobicy response did not match the expected job list.");
  }
  return parsed.data.jobs.map((job) => ({
    id: String(job.id),
    source: "jobicy",
    title: job.jobTitle,
    company: job.companyName,
    url: job.url,
    location: job.jobGeo,
    postedAt: job.pubDate,
    excerpt: job.jobExcerpt,
    salaryMin: readSalary(job.salaryMin),
    salaryMax: readSalary(job.salaryMax),
    salaryCurrency: job.salaryCurrency,
    salaryPeriod: job.salaryPeriod,
  }));
}

export function parseRemotiveJobs(payload: unknown): IncomingJob[] {
  const parsed = remotiveResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Remotive response did not match the expected job list.");
  }
  return parsed.data.jobs.map((job) => {
    const salary = parseRemotiveSalary(job.salary);
    const place = job.candidate_required_location.trim();
    return {
      id: String(job.id),
      source: "remotive",
      title: job.title,
      company: job.company_name,
      url: job.url,
      location: place.length > 0 ? `Remote, ${place}` : "Remote",
      postedAt: job.publication_date.endsWith("Z") ? job.publication_date : `${job.publication_date}Z`,
      excerpt: "",
      salaryMin: salary.min,
      salaryMax: salary.max,
      salaryCurrency: salary.currency,
      salaryPeriod: salary.period,
    };
  });
}

export function parseRemotiveSalary(salary: string): {
  min: number | null;
  max: number | null;
  currency: string | null;
  period: string | null;
} {
  const text = salary.trim();
  if (text.length === 0) {
    return { min: null, max: null, currency: null, period: null };
  }
  const amounts = [...text.matchAll(/\$?\s*(\d+(?:,\d{3})*(?:\.\d+)?|\d+,\d{1,2})\s*([kK])?/g)].flatMap((match) => {
    const raw = match[1] ?? "";
    const normalized = /,\d{3}/.test(raw) ? raw.replaceAll(",", "") : raw.replace(",", ".");
    const value = Number(normalized);
    if (!Number.isFinite(value)) {
      return [];
    }
    return [match[2] ? value * 1000 : value];
  });
  if (amounts.length === 0) {
    return { min: null, max: null, currency: null, period: null };
  }
  const hourly = /hour|\/\s*hr/i.test(text);
  return {
    min: amounts[0] ?? null,
    max: amounts[1] ?? amounts[0] ?? null,
    currency: text.includes("$") ? "USD" : null,
    period: hourly ? "hourly" : "yearly",
  };
}

function readSalary(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

export type BoardFetcher = (url: string) => Promise<Response>;

export async function fetchDiscoveryJobs(
  fetcher: BoardFetcher = fetch,
  now = new Date(),
): Promise<IncomingJob[]> {
  const jobs: IncomingJob[] = [];
  const seen = new Set<string>();
  for (const url of JOBICY_URLS) {
    const response = await fetcher(url);
    if (!response.ok) {
      throw new Error(`Jobicy request failed with status ${response.status}.`);
    }
    for (const job of parseJobicyJobs(await response.json())) {
      const key = `${job.source}:${job.id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      jobs.push(job);
    }
  }
  for (const job of await loadRemotiveJobs(fetcher, now)) {
    const key = `${job.source}:${job.id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    jobs.push(job);
  }
  return jobs;
}

export async function refreshDashboard(
  dashboard: JobDashboard,
  fetcher: BoardFetcher = fetch,
  now = new Date(),
): Promise<{ added: number; alreadyTracked: number; remotiveError: string | null }> {
  const jobs: IncomingJob[] = [];
  const seen = new Set<string>();
  for (const url of JOBICY_URLS) {
    const response = await fetcher(url);
    if (!response.ok) {
      throw new Error(`Jobicy request failed with status ${response.status}.`);
    }
    for (const job of parseJobicyJobs(await response.json())) {
      const key = `${job.source}:${job.id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      jobs.push(job);
    }
  }
  let remotiveError: string | null = null;
  try {
    for (const job of await loadRemotiveJobs(fetcher, now)) {
      const key = `${job.source}:${job.id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      jobs.push(job);
    }
  } catch (error) {
    remotiveError = error instanceof Error ? error.message : "Remotive could not be reached.";
  }
  const profile = getCandidateProfile();
  const technologies = profile.evidence.flatMap((item) => item.technologies);
  const result = dashboard.addRecent(
    jobs,
    technologies,
    profile.preferences.location,
    now,
    profile.preferences.minimumBasePay,
  );
  return { ...result, remotiveError };
}

async function loadRemotiveJobs(fetcher: BoardFetcher, now: Date): Promise<IncomingJob[]> {
  if (
    fetcher === fetch &&
    remotiveCache &&
    now.getTime() - remotiveCache.fetchedAt < REMOTIVE_CACHE_MS
  ) {
    return remotiveCache.jobs;
  }
  const response = await fetcher(REMOTIVE_URL);
  if (!response.ok) {
    throw new Error(`Remotive request failed with status ${response.status}.`);
  }
  const jobs = parseRemotiveJobs(await response.json());
  if (fetcher === fetch) {
    remotiveCache = { fetchedAt: now.getTime(), jobs };
  }
  return jobs;
}
