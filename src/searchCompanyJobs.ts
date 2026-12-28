import * as z from "zod";
import { getCompany } from "./companies.js";
import { fetchGreenhouseJobs, GreenhouseSearchError, type GreenhouseFetcher } from "./greenhouseJobs.js";
import { fetchLeverJobs, LeverSearchError, type LeverFetcher } from "./leverJobs.js";
import { fetchWhoIsHiringJobs, HnSearchError, type HnFetcher } from "./hnJobs.js";
import { searchJobs, type JobBoardFetcher, type JobListing } from "./searchJobs.js";
import { saveStoredJob } from "./jobs.js";
import { defaultRadarDatabasePath } from "./radarDb.js";
import { recordSourceCheck } from "./sourceRegistry.js";

export const searchCompanyJobsInputSchema = z.strictObject({
  companyId: z.number().int().positive(),
  limit: z.number().int().positive().max(20),
  greenhouseBoard: z.string().min(1).optional(),
  leverSite: z.string().min(1).optional(),
  includeHackerNews: z.boolean().optional(),
});

export type SearchCompanyJobsInput = z.infer<typeof searchCompanyJobsInputSchema>;

export type CompanyJobSearchResult = {
  companyId: number;
  companyName: string;
  outcome: "confirmed_matching_openings" | "no_matching_openings" | "incomplete";
  listings: JobListing[];
  checkedSources: string[];
  errors: string[];
  fixture: boolean;
};

function companyMatches(listingCompany: string, companyName: string, domain: string): boolean {
  const listing = listingCompany.trim().toLowerCase();
  const name = companyName.trim().toLowerCase();
  return listing === name || listing.includes(name) || name.includes(listing) || listing.includes(domain);
}

export async function searchCompanyJobs(
  input: SearchCompanyJobsInput,
  options: {
    databasePath?: string;
    boardFetcher?: JobBoardFetcher;
    hnFetcher?: HnFetcher;
    greenhouseFetcher?: GreenhouseFetcher;
    leverFetcher?: LeverFetcher;
    now?: Date;
  } = {},
): Promise<CompanyJobSearchResult> {
  const parsed = searchCompanyJobsInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error("Company job search is invalid.");
  }

  const databasePath = options.databasePath ?? defaultRadarDatabasePath;
  const company = getCompany(parsed.data.companyId, databasePath);
  const listings: JobListing[] = [];
  const checkedSources: string[] = [];
  const errors: string[] = [];
  let fixture = company.fixture;

  try {
    const boardListings = await searchJobs(
      { limit: 50, company: company.name },
      options.boardFetcher,
      options.now,
    );
    checkedSources.push("jobicy", "remotive");
    listings.push(...boardListings);
    recordSourceCheck("jobicy", boardListings.some((item) => item.source === "jobicy") ? "ok" : "empty", null, databasePath);
    recordSourceCheck("remotive", boardListings.some((item) => item.source === "remotive") ? "ok" : "empty", null, databasePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Job board request failed.";
    errors.push(message);
    recordSourceCheck("jobicy", "error", message, databasePath);
    recordSourceCheck("remotive", "error", message, databasePath);
  }

  if (parsed.data.greenhouseBoard) {
    try {
      const greenhouse = await fetchGreenhouseJobs(
        parsed.data.greenhouseBoard,
        company.name,
        options.greenhouseFetcher,
      );
      checkedSources.push("greenhouse");
      recordSourceCheck("greenhouse", greenhouse.length === 0 ? "empty" : "ok", null, databasePath);
      fixture = fixture || parsed.data.greenhouseBoard.endsWith(".example");
      for (const job of greenhouse) {
        listings.push({
          source: job.source,
          key: job.key,
          company: job.company,
          title: job.title,
          postingUrl: job.postingUrl,
          postedAt: job.postedAt ?? new Date().toISOString(),
          ...(job.location ? { location: job.location } : {}),
          ...(job.excerpt ? { excerpt: job.excerpt } : {}),
        });
      }
    } catch (error) {
      const message =
        error instanceof GreenhouseSearchError ? error.message : "Greenhouse request failed.";
      errors.push(message);
      recordSourceCheck("greenhouse", "error", message, databasePath);
    }
  }

  if (parsed.data.leverSite) {
    try {
      const lever = await fetchLeverJobs(
        parsed.data.leverSite,
        company.name,
        options.leverFetcher,
      );
      checkedSources.push("lever");
      recordSourceCheck("lever", lever.length === 0 ? "empty" : "ok", null, databasePath);
      fixture = fixture || parsed.data.leverSite.endsWith(".example") || parsed.data.leverSite === "lumenstack";
      for (const job of lever) {
        listings.push({
          source: job.source,
          key: job.key,
          company: job.company,
          title: job.title,
          postingUrl: job.postingUrl,
          postedAt: job.postedAt ?? new Date().toISOString(),
          ...(job.location ? { location: job.location } : {}),
          ...(job.excerpt ? { excerpt: job.excerpt } : {}),
          ...(job.compensation
            ? { reportedPay: { summary: job.compensation, components: [] } }
            : {}),
        });
      }
    } catch (error) {
      const message = error instanceof LeverSearchError ? error.message : "Lever request failed.";
      errors.push(message);
      recordSourceCheck("lever", "error", message, databasePath);
    }
  }

  if (parsed.data.includeHackerNews !== false) {
    try {
      const hnJobs = await fetchWhoIsHiringJobs(options.hnFetcher);
      checkedSources.push("hackernews");
      const matched = hnJobs.filter((job) =>
        companyMatches(job.company, company.name, company.canonicalDomain),
      );
      recordSourceCheck("hackernews", matched.length === 0 ? "empty" : "ok", null, databasePath);
      listings.push(...matched);
    } catch (error) {
      const message = error instanceof HnSearchError ? error.message : "Hacker News request failed.";
      errors.push(message);
      recordSourceCheck("hackernews", "error", message, databasePath);
    }
  }

  const unique = new Map<string, JobListing>();
  for (const listing of listings) {
    unique.set(listing.key, listing);
  }
  const bounded = [...unique.values()].slice(0, parsed.data.limit);

  for (const listing of bounded) {
    const [provider, ...rest] = listing.key.split(":");
    saveStoredJob(
      {
        companyId: company.id,
        provider: provider || listing.source,
        externalId: rest.join(":") || listing.key,
        canonicalUrl: listing.postingUrl,
        title: listing.title,
        description: listing.excerpt ?? null,
        location: listing.location ?? null,
        compensation: listing.reportedPay?.summary ?? null,
        postedAt: listing.postedAt,
        fixture,
      },
      databasePath,
    );
  }

  let outcome: CompanyJobSearchResult["outcome"];
  if (bounded.length > 0) {
    outcome = "confirmed_matching_openings";
  } else if (errors.length > 0 || checkedSources.length === 0) {
    outcome = "incomplete";
  } else {
    outcome = "no_matching_openings";
  }

  return {
    companyId: company.id ?? parsed.data.companyId,
    companyName: company.name,
    outcome,
    listings: bounded,
    checkedSources,
    errors,
    fixture,
  };
}
