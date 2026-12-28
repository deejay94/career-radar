import * as z from "zod";

const jobSchema = z.object({
  id: z.union([z.string(), z.number()]),
  text: z.string().min(1),
  hostedUrl: z.string().min(1),
  createdAt: z.number().optional(),
  workplaceType: z.string().optional(),
  descriptionPlain: z.string().optional(),
  categories: z
    .object({
      location: z.string().optional(),
    })
    .optional(),
  salaryRange: z
    .object({
      currency: z.string().optional(),
      interval: z.string().optional(),
      min: z.number().optional(),
      max: z.number().optional(),
    })
    .optional(),
});

export type LeverFetcher = (url: string) => Promise<Response>;

export type LeverListing = {
  source: "lever";
  key: string;
  company: string;
  title: string;
  location?: string;
  postingUrl: string;
  postedAt?: string;
  excerpt?: string;
  workplaceType?: string;
  compensation?: string;
};

export class LeverSearchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "LeverSearchError";
    this.status = status;
  }
}

export function leverSiteUrl(site: string, limit = 20): string {
  return `https://api.lever.co/v0/postings/${encodeURIComponent(site)}?mode=json&limit=${limit}`;
}

function compensationLabel(range: z.infer<typeof jobSchema>["salaryRange"]): string | undefined {
  if (!range || (range.min == null && range.max == null)) {
    return undefined;
  }
  const currency = range.currency ?? "USD";
  const interval = range.interval ?? "year";
  if (range.min != null && range.max != null) {
    return `${currency} ${range.min}–${range.max} / ${interval}`;
  }
  if (range.min != null) {
    return `${currency} ${range.min}+ / ${interval}`;
  }
  return `${currency} up to ${range.max} / ${interval}`;
}

export async function fetchLeverJobs(
  site: string,
  companyName: string,
  fetcher: LeverFetcher = fetch,
  limit = 20,
): Promise<LeverListing[]> {
  const token = site.trim();
  if (token.length === 0) {
    throw new LeverSearchError("Lever site name is missing.");
  }

  const response = await fetcher(leverSiteUrl(token, limit));
  if (!response.ok) {
    throw new LeverSearchError(`Lever request failed with status ${response.status}.`, response.status);
  }

  const parsed = z.array(jobSchema).safeParse(await response.json());
  if (!parsed.success) {
    throw new LeverSearchError("Lever response did not match the expected job list.");
  }

  return parsed.data.map((job) => {
    const location = job.categories?.location?.trim();
    const excerpt = job.descriptionPlain?.replaceAll(/\s+/g, " ").trim();
    const compensation = compensationLabel(job.salaryRange);
    return {
      source: "lever" as const,
      key: `lever:${token}:${job.id}`,
      company: companyName,
      title: job.text,
      postingUrl: job.hostedUrl,
      ...(location ? { location } : {}),
      ...(job.createdAt ? { postedAt: new Date(job.createdAt).toISOString() } : {}),
      ...(excerpt ? { excerpt: excerpt.slice(0, 500) } : {}),
      ...(job.workplaceType ? { workplaceType: job.workplaceType } : {}),
      ...(compensation ? { compensation } : {}),
    };
  });
}
