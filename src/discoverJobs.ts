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
});

const jobicyResponseSchema = z.object({
  jobs: z.array(jobicyJobSchema).optional().default([]),
});

export const JOBICY_URL = "https://jobicy.com/api/v2/remote-jobs?count=50&tag=engineer";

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
  }));
}

export async function refreshDashboard(
  dashboard: JobDashboard,
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<{ added: number; alreadyTracked: number }> {
  const response = await fetcher(JOBICY_URL);
  if (!response.ok) {
    throw new Error(`Jobicy request failed with status ${response.status}.`);
  }
  const jobs = parseJobicyJobs(await response.json());
  const profile = getCandidateProfile();
  const technologies = profile.evidence.flatMap((item) => item.technologies);
  return dashboard.addRecent(jobs, technologies, profile.preferences.location, now);
}
