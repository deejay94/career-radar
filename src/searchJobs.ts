import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";

const BOARD_FILENAME = "board.example.json";
const SOURCE = "ashby";
const BOARD_ENDPOINT = "https://api.ashbyhq.com/posting-api/job-board";

const boardConfigPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  BOARD_FILENAME,
);

const nonEmptyString = z.string().min(1);

const boardConfigSchema = z.strictObject({
  boardName: nonEmptyString,
  company: nonEmptyString,
  databasePath: nonEmptyString,
});

export const searchQuerySchema = z.strictObject({
  titleTerms: z.array(nonEmptyString).optional(),
  limit: z.number().int().positive(),
});

const payComponentSchema = z.object({
  compensationType: z.string().nullish(),
  interval: z.string().nullish(),
  currencyCode: z.string().nullish(),
  minValue: z.number().nullish(),
  maxValue: z.number().nullish(),
});

const ashbyJobSchema = z.object({
  id: z.string().nullish(),
  title: z.string().nullish(),
  location: z.string().nullish(),
  isListed: z.boolean().nullish(),
  workplaceType: z.string().nullish(),
  descriptionPlain: z.string().nullish(),
  descriptionHtml: z.string().nullish(),
  jobUrl: z.string().nullish(),
  shouldDisplayCompensationOnJobPostings: z.boolean().nullish(),
  compensation: z
    .object({
      compensationTierSummary: z.string().nullish(),
      scrapeableCompensationSalarySummary: z.string().nullish(),
      summaryComponents: z.array(payComponentSchema).nullish(),
    })
    .nullish(),
});

const ashbyBoardSchema = z.object({
  jobs: z.array(z.unknown()),
});

type BoardConfig = z.infer<typeof boardConfigSchema>;
type AshbyJob = z.infer<typeof ashbyJobSchema>;

export type PayComponent = {
  compensationType?: string;
  interval?: string;
  currencyCode?: string;
  minimum?: number;
  maximum?: number;
};

export type ReportedPay = {
  summary?: string;
  components: PayComponent[];
};

export type JobListing = {
  source: typeof SOURCE;
  key: string;
  company: string;
  title?: string;
  location?: string;
  workplaceType?: string;
  description?: string;
  postingUrl?: string;
  reportedPay?: ReportedPay;
};

export type JobSearchQuery = {
  titleTerms?: string[];
  limit: number;
};

export type JobBoardFetcher = (url: string) => Promise<Response>;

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

function omitUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function knownString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBoardConfig(): BoardConfig {
  let text: string;
  try {
    text = readFileSync(boardConfigPath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code === "ENOENT") {
      throw new JobSearchError(`Job board configuration is missing (${BOARD_FILENAME}).`);
    }
    throw new JobSearchError(`Job board configuration could not be read (${BOARD_FILENAME}).`);
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new JobSearchError(`Job board configuration is not valid JSON (${BOARD_FILENAME}).`);
  }

  const parsed = boardConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new JobSearchError(
      invalidMessage(
        parsed.error.issues,
        "Job board configuration",
        `Job board configuration has an invalid shape (${BOARD_FILENAME}).`,
      ),
    );
  }
  return parsed.data;
}

function boardUrl(boardName: string): string {
  return `${BOARD_ENDPOINT}/${encodeURIComponent(boardName)}?includeCompensation=true`;
}

function titleMatches(title: string | undefined, titleTerms: string[]): boolean {
  if (titleTerms.length === 0) {
    return true;
  }
  if (!title) {
    return false;
  }

  const haystack = title.toLowerCase();
  return titleTerms.every((term) => haystack.includes(term.toLowerCase()));
}

function stableKey(job: AshbyJob): string | undefined {
  const id = knownString(job.id);
  if (id) {
    return `${SOURCE}:${id}`;
  }

  const postingUrl = knownString(job.jobUrl);
  if (postingUrl) {
    return `${SOURCE}:${postingUrl}`;
  }

  return undefined;
}

function reportedPay(job: AshbyJob): ReportedPay | undefined {
  if (job.shouldDisplayCompensationOnJobPostings === false) {
    return undefined;
  }

  const compensation = job.compensation;
  if (!compensation) {
    return undefined;
  }

  const summary =
    knownString(compensation.scrapeableCompensationSalarySummary) ??
    knownString(compensation.compensationTierSummary);
  const components = (compensation.summaryComponents ?? []).flatMap((component) => {
    const normalized = omitUndefined({
      compensationType: knownString(component.compensationType),
      interval: knownString(component.interval),
      currencyCode: knownString(component.currencyCode),
      minimum: typeof component.minValue === "number" ? component.minValue : undefined,
      maximum: typeof component.maxValue === "number" ? component.maxValue : undefined,
    });
    return Object.keys(normalized).length > 0 ? [normalized] : [];
  });

  if (!summary && components.length === 0) {
    return undefined;
  }

  return {
    ...(summary ? { summary } : {}),
    components,
  };
}

function toListing(job: AshbyJob, company: string): JobListing {
  const key = stableKey(job);
  if (!key) {
    throw new JobSearchError("Job board response had an unexpected shape.");
  }

  const title = knownString(job.title);
  const location = knownString(job.location);
  const workplaceType = knownString(job.workplaceType);
  const description = knownString(job.descriptionPlain) ?? knownString(job.descriptionHtml);
  const postingUrl = knownString(job.jobUrl);
  const pay = reportedPay(job);

  return {
    source: SOURCE,
    key,
    company,
    ...(title ? { title } : {}),
    ...(location ? { location } : {}),
    ...(workplaceType ? { workplaceType } : {}),
    ...(description ? { description } : {}),
    ...(postingUrl ? { postingUrl } : {}),
    ...(pay ? { reportedPay: pay } : {}),
  };
}

function parseJobs(payload: unknown): AshbyJob[] {
  const envelope = ashbyBoardSchema.safeParse(payload);
  if (!envelope.success) {
    throw new JobSearchError("Job board response had an unexpected shape.");
  }

  return envelope.data.jobs.map((job) => {
    const parsed = ashbyJobSchema.safeParse(job);
    if (!parsed.success) {
      throw new JobSearchError("Job board response had an unexpected shape.");
    }
    return parsed.data;
  });
}

export async function searchJobs(
  query: JobSearchQuery,
  fetcher: JobBoardFetcher = fetch,
): Promise<JobListing[]> {
  const parsedQuery = searchQuerySchema.safeParse(query);
  if (!parsedQuery.success) {
    throw new JobSearchError(
      invalidMessage(parsedQuery.error.issues, "Job search", "Job search is invalid."),
    );
  }

  const { boardName, company } = readBoardConfig();
  const titleTerms = parsedQuery.data.titleTerms ?? [];
  let response: Response;
  try {
    response = await fetcher(boardUrl(boardName));
  } catch {
    throw new JobSearchError("Job board request failed.");
  }

  if (!response.ok) {
    throw new JobSearchError(`Job board request failed with status ${response.status}.`, response.status);
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    throw new JobSearchError("Job board response was not valid JSON.");
  }

  const matches = parseJobs(payload).filter((job) => {
    return job.isListed === true && titleMatches(knownString(job.title), titleTerms);
  });

  if (matches.some((job) => stableKey(job) === undefined)) {
    throw new JobSearchError("Job board response had an unexpected shape.");
  }

  return matches.slice(0, parsedQuery.data.limit).map((job) => toListing(job, company));
}
