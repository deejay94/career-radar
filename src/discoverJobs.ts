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

export function parseJobicyJobs(payload: unknown): IncomingJob[] {
  const parsed = jobicyResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Jobicy response did not match the expected job list.");
  }
  return parsed.data.jobs.map((job) => ({
    id: String(job.id),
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

function readSalary(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

export async function refreshDashboard(
  dashboard: JobDashboard,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<{ added: number; alreadyTracked: number }> {
  const jobs: IncomingJob[] = [];
  const seen = new Set<string>();
  for (const url of JOBICY_URLS) {
    const response = await fetcher(url);
    if (!response.ok) {
      throw new Error(`Jobicy request failed with status ${response.status}.`);
    }
    for (const job of parseJobicyJobs(await response.json())) {
      if (seen.has(job.id)) {
        continue;
      }
      seen.add(job.id);
      jobs.push(job);
    }
  }
  const profile = getCandidateProfile();
  const technologies = profile.evidence.flatMap((item) => item.technologies);
  return dashboard.addRecent(
    jobs,
    technologies,
    profile.preferences.location,
    now,
    profile.preferences.minimumBasePay,
  );
}
