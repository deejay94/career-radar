import * as z from "zod";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";

const ashbyJobSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().min(1),
    location: z.string().optional().nullable(),
    secondaryLocations: z.array(z.object({ location: z.string().optional() }).passthrough()).optional(),
    isRemote: z.boolean().optional().nullable(),
    workplaceType: z.string().optional().nullable(),
    descriptionHtml: z.string().optional().nullable(),
    descriptionPlain: z.string().optional().nullable(),
    publishedAt: z.string().optional().nullable(),
    employmentType: z.string().optional().nullable(),
    jobUrl: z.string().optional().nullable(),
    applyUrl: z.string().optional().nullable(),
    isListed: z.boolean().optional(),
    compensation: z
      .object({
        compensationTierSummary: z.string().optional().nullable(),
        scrapeableCompensationSalarySummary: z.string().optional().nullable(),
      })
      .passthrough()
      .optional()
      .nullable(),
  })
  .passthrough();

const ashbyBoardSchema = z
  .object({
    jobs: z.array(ashbyJobSchema).optional().default([]),
  })
  .passthrough();

export type AshbyJob = {
  provider: "ashby";
  boardId: string;
  externalId: string | null;
  title: string;
  location: string | null;
  workplaceType: string | null;
  employmentType: string | null;
  description: string | null;
  applicationUrl: string;
  sourceUrl: string;
  salaryText: string | null;
  publishedAt: string | null;
};

export class AshbySearchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "AshbySearchError";
    this.status = status;
  }
}

export function ashbyBoardUrl(board: string): string {
  return `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}?includeCompensation=true`;
}

export async function fetchAshbyBoard(board: string, options: SafeFetchOptions = {}): Promise<AshbyJob[]> {
  const token = board.trim();
  if (!token) {
    throw new AshbySearchError("Ashby board name is missing.");
  }

  let response;
  try {
    response = await safeFetch(ashbyBoardUrl(token), {
      ...options,
      maxBytes: options.maxBytes ?? 25_000_000,
      headers: { accept: "application/json", ...options.headers },
    });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : undefined;
    throw new AshbySearchError(error instanceof Error ? error.message : "Ashby request failed.", status);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(response.body) as unknown;
  } catch {
    throw new AshbySearchError("Ashby response was not valid JSON.");
  }

  const parsed = ashbyBoardSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AshbySearchError("Ashby response did not match the expected job list.");
  }

  return parsed.data.jobs
    .filter((job) => job.isListed !== false)
    .map((job) => {
      const sourceUrl = job.jobUrl?.trim() || `https://jobs.ashbyhq.com/${token}`;
      const locations = [job.location, ...(job.secondaryLocations ?? []).map((item) => item.location)]
        .map((item) => item?.trim())
        .filter((item): item is string => Boolean(item));
      return {
        provider: "ashby" as const,
        boardId: token,
        externalId: job.id ?? ashbyIdFromUrl(sourceUrl),
        title: job.title,
        location: locations.join("; ") || null,
        workplaceType: job.workplaceType ?? (job.isRemote ? "Remote" : null),
        employmentType: job.employmentType ?? null,
        description: job.descriptionPlain?.trim() || job.descriptionHtml?.trim() || null,
        applicationUrl: job.applyUrl?.trim() || sourceUrl,
        sourceUrl,
        salaryText:
          job.compensation?.scrapeableCompensationSalarySummary?.trim() ||
          job.compensation?.compensationTierSummary?.trim() ||
          null,
        publishedAt: job.publishedAt ?? null,
      };
    });
}

export function ashbyIdFromUrl(urlValue: string): string | null {
  try {
    const parts = new URL(urlValue).pathname.split("/").filter(Boolean);
    return parts[1] ?? null;
  } catch {
    return null;
  }
}
