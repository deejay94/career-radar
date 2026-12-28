import * as z from "zod";

const jobSchema = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string().min(1),
  absolute_url: z.string().min(1),
  updated_at: z.string().optional(),
  location: z.object({ name: z.string().optional() }).optional(),
  content: z.string().optional(),
});

const boardSchema = z.object({
  jobs: z.array(jobSchema).optional().default([]),
});

export type GreenhouseFetcher = (url: string) => Promise<Response>;

export type GreenhouseListing = {
  source: "greenhouse";
  key: string;
  company: string;
  title: string;
  location?: string;
  postingUrl: string;
  postedAt?: string;
  excerpt?: string;
};

export class GreenhouseSearchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "GreenhouseSearchError";
    this.status = status;
  }
}

export function greenhouseBoardUrl(board: string): string {
  return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs?content=true`;
}

export async function fetchGreenhouseJobs(
  board: string,
  companyName: string,
  fetcher: GreenhouseFetcher = fetch,
): Promise<GreenhouseListing[]> {
  const token = board.trim();
  if (token.length === 0) {
    throw new GreenhouseSearchError("Greenhouse board token is missing.");
  }

  const response = await fetcher(greenhouseBoardUrl(token));
  if (!response.ok) {
    throw new GreenhouseSearchError(
      `Greenhouse request failed with status ${response.status}.`,
      response.status,
    );
  }

  const parsed = boardSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new GreenhouseSearchError("Greenhouse response did not match the expected job list.");
  }

  return parsed.data.jobs.map((job) => {
    const location = job.location?.name?.trim();
    const excerpt = job.content?.replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ").trim();
    return {
      source: "greenhouse" as const,
      key: `greenhouse:${token}:${job.id}`,
      company: companyName,
      title: job.title,
      postingUrl: job.absolute_url,
      ...(location ? { location } : {}),
      ...(job.updated_at ? { postedAt: job.updated_at } : {}),
      ...(excerpt ? { excerpt: excerpt.slice(0, 500) } : {}),
    };
  });
}
