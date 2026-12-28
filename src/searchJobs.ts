import * as z from "zod";
import { fetchDiscoveryJobs, type BoardFetcher } from "./discoverJobs.js";
import { formatReportedPay, isDiscoverable, jobsPostedSince } from "./jobDashboard.js";

const nonEmptyString = z.string().min(1);

export const searchQuerySchema = z.strictObject({
  titleTerms: z.array(nonEmptyString).optional(),
  company: nonEmptyString.optional(),
  limit: z.number().int().positive(),
});

export type JobListing = {
  source: string;
  key: string;
  company: string;
  title: string;
  location?: string;
  postingUrl: string;
  postedAt: string;
  excerpt?: string;
  reportedPay?: {
    summary: string;
    components: [];
  };
};

export type JobSearchQuery = {
  titleTerms?: string[];
  company?: string;
  limit: number;
};

export type JobBoardFetcher = BoardFetcher;

export class JobSearchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "JobSearchError";
    this.status = status;
  }
}

function formatPath(path: PropertyKey[]): string {
  if (path.length === 0) {
    return "value";
  }
  return path.map((segment) => String(segment)).join(".");
}

function describeIssue(issue: z.ZodIssue, label: string): string {
  const path = formatPath(issue.path);
  switch (issue.code) {
    case "invalid_type":
      return `${label} is invalid at ${path}: expected ${issue.expected}.`;
    case "unrecognized_keys":
      return `${label} is invalid at ${path}: unexpected field ${issue.keys.join(", ")}.`;
    case "invalid_value":
      return `${label} is invalid at ${path}: expected ${issue.values.join(" or ")}.`;
    case "too_small":
      if (issue.origin === "array") {
        return `${label} is invalid at ${path}: expected at least one entry.`;
      }
      if (issue.origin === "number" || issue.origin === "int") {
        return `${label} is invalid at ${path}: expected a positive integer.`;
      }
      return `${label} is invalid at ${path}: expected a non-empty value.`;
    default:
      return `${label} is invalid at ${path}.`;
  }
}

function invalidMessage(issues: z.ZodIssue[], label: string, fallback: string): string {
  if (issues.length === 0) {
    return fallback;
  }
  return issues.map((issue) => describeIssue(issue, label)).join("\n");
}

function titleMatches(title: string, titleTerms: string[]): boolean {
  if (titleTerms.length === 0) {
    return true;
  }
  const haystack = title.toLowerCase();
  return titleTerms.every((term) => haystack.includes(term.toLowerCase()));
}

function companyMatches(company: string, filter?: string): boolean {
  if (!filter) {
    return true;
  }
  return company.toLowerCase().includes(filter.toLowerCase());
}

function statusFromMessage(message: string): number | undefined {
  const match = message.match(/status (\d+)/);
  return match ? Number(match[1]) : undefined;
}

export async function searchJobs(
  query: JobSearchQuery,
  fetcher: JobBoardFetcher = fetch,
  now = new Date(),
): Promise<JobListing[]> {
  const parsedQuery = searchQuerySchema.safeParse(query);
  if (!parsedQuery.success) {
    throw new JobSearchError(
      invalidMessage(parsedQuery.error.issues, "Job search", "Job search is invalid."),
    );
  }

  let jobs;
  try {
    jobs = await fetchDiscoveryJobs(fetcher, now);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Job board request failed.";
    throw new JobSearchError(message, statusFromMessage(message));
  }

  const titleTerms = parsedQuery.data.titleTerms ?? [];
  return jobsPostedSince(jobs, now)
    .filter(
      (job) =>
        isDiscoverable(job.title, job.location) &&
        titleMatches(job.title, titleTerms) &&
        companyMatches(job.company, parsedQuery.data.company),
    )
    .slice(0, parsedQuery.data.limit)
    .map((job) => {
      const pay = formatReportedPay(job);
      const location = job.location.trim();
      const excerpt = job.excerpt.trim();
      return {
        source: job.source,
        key: `${job.source}:${job.id}`,
        company: job.company,
        title: job.title,
        postingUrl: job.url,
        postedAt: job.postedAt,
        ...(location ? { location } : {}),
        ...(excerpt ? { excerpt } : {}),
        ...(pay ? { reportedPay: { summary: pay, components: [] } } : {}),
      };
    });
}
