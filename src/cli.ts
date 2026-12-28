import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db.js";
import { discoverCareerSources, listCareerSources } from "./discoverCareers.js";
import { importCompanies, listCompanies, readCompanyList } from "./importCompanies.js";
import { createSearchClientFromEnv, searchBudgetFromEnv, type SearchUsage } from "./searchApi.js";
import { loadDiscoveryConfig } from "./discoveryConfig.js";
import { describeJob, runJobDiscovery } from "./jobDiscovery.js";
import { runStartupJobsDiscovery } from "./startupJobsDiscovery.js";
import { STARTUP_JOBS_ATTRIBUTION } from "./startupJobs.js";
import { runHnDiscovery } from "./hnDiscovery.js";
import { renormalizeStoredJobs } from "./persistJobs.js";
import { fetchYcOssHiringCompanies, selectHiringSample } from "./ycOss.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const defaultCompanyList = join(repoRoot, "fixtures", "companies.manual.json");

loadLocalEnv(join(repoRoot, ".env"));

function loadLocalEnv(filePath: string): void {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^['"]|['"]$/g, "");
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  return process.argv[index + 1];
}

function printTable(
  rows: Array<{
    companyName: string;
    website: string | null;
    careersUrl: string | null;
    provider: string | null;
    status: string;
    discoveryMethod: string | null;
  }>,
): void {
  const headers = ["Company", "Website", "Careers URL", "ATS", "Method", "Status"];
  const values = rows.map((row) => [
    row.companyName,
    row.website ?? "unknown",
    row.careersUrl ?? "unknown",
    row.provider ?? "unknown",
    row.discoveryMethod ?? "unknown",
    row.status,
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...values.map((row) => row[index]?.length ?? 0)),
  );
  const format = (cols: string[]) => cols.map((col, index) => col.padEnd(widths[index] ?? 0)).join("  ");
  console.log(format(headers));
  console.log(format(widths.map((width) => "-".repeat(width))));
  for (const row of values) {
    console.log(format(row));
  }
}

function countBy(values: Array<string | null>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const key = value ?? "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function printCounts(label: string, counts: Record<string, number>): void {
  const parts = Object.entries(counts)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, count]) => `${key} ${count}`);
  console.log(`${label}: ${parts.join(", ") || "none"}`);
}

async function discover(): Promise<void> {
  const source = argValue("--source") ?? "yc-oss";
  const companyList = argValue("--companies") ?? defaultCompanyList;
  const limit = Number(argValue("--limit") ?? "20");
  const offset = Number(argValue("--offset") ?? "0");
  const refresh = process.argv.includes("--refresh");
  const db = openDatabase();
  const startedAt = new Date().toISOString();

  try {
    if (source !== "yc-oss" && source !== "manual") {
      throw new Error("Source must be yc-oss or manual.");
    }

    const sampleLimit = (Number.isFinite(offset) ? offset : 0) + (Number.isFinite(limit) ? limit : 20);
    const companies =
      source === "manual"
        ? readCompanyList(companyList).slice(offset, sampleLimit)
        : selectHiringSample(await fetchYcOssHiringCompanies(), sampleLimit).slice(
            Number.isFinite(offset) ? offset : 0,
          );

    const imported = importCompanies(db, companies, source === "manual" ? "manual" : "yc-oss");
    const importedIds = new Set(companies.map((company) => company.sourceId));
    const stored = listCompanies(db).filter(
      (company) => company.source === (source === "manual" ? "manual" : "yc-oss") && importedIds.has(company.sourceId),
    );
    const searchClient = createSearchClientFromEnv();
    const searchUsage: SearchUsage = {
      requests: 0,
      cachedHits: 0,
      estimatedCostUsd: 0,
      budget: searchBudgetFromEnv(),
      provider: searchClient?.provider ?? "brave",
      skippedReason: searchClient ? null : "Search API key is not configured.",
    };
    const discovered = await discoverCareerSources(db, stored, {
      refresh,
      searchClient,
      searchBudget: searchUsage.budget,
      searchUsage,
    });
    const cached = discovered.filter((row) => row.cached).length;
    const resolved = discovered.filter((row) => row.status === "resolved").length;
    const unresolved = discovered.filter((row) => row.status === "unresolved").length;
    const failed = discovered.filter((row) => row.status === "failed").length;

    console.log(
      `Source: ${source}. Sample size: ${companies.length}. Offset: ${Number.isFinite(offset) ? offset : 0}. Hiring flags are hints, not proof of openings.`,
    );
    console.log(
      `Imported ${imported.imported} new, updated ${imported.updated}, skipped ${imported.duplicates} duplicate domains. Total companies: ${imported.total}.`,
    );
    console.log(
      `Discovery: ${resolved} resolved, ${unresolved} unresolved, ${failed} failed, ${cached} cached.`,
    );
    const rows = listCareerSources(db).filter((row) =>
      stored.some((company) => company.id === row.companyId),
    );
    printTable(rows);
    printCounts(
      "ATS breakdown",
      countBy(rows.filter((row) => row.status === "resolved").map((row) => row.provider ?? "custom")),
    );
    printCounts(
      "Discovery method breakdown",
      countBy(discovered.map((row) => (row.cached ? "cache" : row.discoveryMethod))),
    );
    console.log(
      `Search API: provider ${searchUsage.provider ?? "none"}, requests ${searchUsage.requests}, cache hits ${searchUsage.cachedHits}, estimated cost $${searchUsage.estimatedCostUsd.toFixed(3)}, budget ${searchUsage.budget}${searchUsage.skippedReason ? `, skipped: ${searchUsage.skippedReason}` : ""}.`,
    );
    console.log(`Run started at ${startedAt}.`);
    const problems = rows.filter((row) => row.status !== "resolved");
    if (problems.length > 0) {
      console.log("");
      console.log("Unresolved or failed:");
      for (const row of problems) {
        console.log(`- ${row.companyName}: ${row.status}${row.error ? ` (${row.error})` : ""}`);
      }
    }
  } finally {
    db.close();
  }
}

async function jobs(): Promise<void> {
  const db = openDatabase();
  try {
    const config = loadDiscoveryConfig();
    const ycCompanies = await fetchYcOssHiringCompanies();
    renormalizeStoredJobs(db, config.employmentTypes);
    const report = await runStartupJobsDiscovery(db, ycCompanies, { config });

    console.log("Job-first discovery");
    console.log(STARTUP_JOBS_ATTRIBUTION);
    console.log(
      `Startup.jobs API: requests ${report.requests}, estimated cost $${report.estimatedCostUsd.toFixed(3)}, budget ${config.startupJobsRequestBudget}. Free tier is 20 requests per minute.`,
    );
    console.log(
      `Jobs: ${report.openJobs.length} open, ${report.completeDescriptions} with complete descriptions, ${report.matchingJobs.length} meeting location and employment criteria.`,
    );
    console.log(
      `Changes: ${report.newJobs} new, ${report.updatedJobs} updated, ${report.duplicateJobs} duplicates, ${report.closedJobs} closed, ${report.deletedStaleJobs} deleted as stale, ${report.skippedIrrelevant} skipped as unrelated.`,
    );
    console.log(
      `Companies stored: ${report.companiesStored}. Company stage unknown: ${report.companyStageUnknown}. YC affiliation: ${report.ycConfirmed} confirmed, ${report.ycUnconfirmed} unconfirmed, ${report.ycUnknown} unknown.`,
    );
    console.log("");
    console.log("Open jobs");
    for (const job of report.openJobs) {
      console.log(`- ${describeJob(job)}`);
    }
    if (report.errors.length > 0) {
      console.log("");
      console.log("Errors:");
      for (const error of report.errors) {
        console.log(`- ${error}`);
      }
    }

    if (config.hackerNewsEnabled && !process.argv.includes("--startup-jobs-only")) {
      await printHnDiscovery(db, ycCompanies, config);
    }

    const runBrave = process.argv.includes("--brave") || config.braveSearchSupplemental;
    if (runBrave) {
      await printBraveJobSearch(db, ycCompanies, config);
    }
  } finally {
    db.close();
  }
}

async function hnJobs(): Promise<void> {
  const db = openDatabase();
  try {
    const config = loadDiscoveryConfig();
    const ycCompanies = await fetchYcOssHiringCompanies();
    renormalizeStoredJobs(db, config.employmentTypes);
    await printHnDiscovery(db, ycCompanies, config);
  } finally {
    db.close();
  }
}

async function printHnDiscovery(
  db: ReturnType<typeof openDatabase>,
  ycCompanies: Awaited<ReturnType<typeof fetchYcOssHiringCompanies>>,
  config: ReturnType<typeof loadDiscoveryConfig>,
): Promise<void> {
  const report = await runHnDiscovery(db, ycCompanies, { config });
  console.log("");
  console.log("Hacker News discovery");
  console.log(
    `Threads: ${report.hiringThreadTitle ?? "hiring thread missing"} (${report.hiringThreadId ?? "n/a"}); ${report.freelancerThreadTitle ?? "freelancer thread missing"} (${report.freelancerThreadId ?? "n/a"}).`,
  );
  console.log(
    `Hacker News API: requests ${report.requests}, estimated cost $${report.estimatedCostUsd.toFixed(3)}. Official Firebase API only; HTML was not scraped.`,
  );
  console.log(
    `Comments: ${report.comments}. Relevant: ${report.relevant}. Skipped unrelated: ${report.skippedIrrelevant}. Seeking-work posts skipped: ${report.skippedSeekingWork}.`,
  );
  console.log(
    `Jobs: ${report.openJobs.length} open HN jobs, ${report.completeDescriptions} with complete descriptions, ${report.matchingJobs.length} meeting location and employment criteria.`,
  );
  console.log(
    `Changes: ${report.newJobs} new, ${report.updatedJobs} updated, ${report.duplicateJobs} duplicates. Verification: ${report.verifiedActive} independently verified active, ${report.recentlyPosted} recently posted.`,
  );
  console.log(
    `Early-stage evidence: ${report.earlyStageEvidence}. Hiring contacts: ${report.hiringContacts}. Founder contacts: ${report.founderContacts}.`,
  );
  console.log("");
  console.log("Open Hacker News jobs");
  for (const job of report.openJobs) {
    console.log(`- ${describeJob(job)}`);
  }
  if (report.errors.length > 0) {
    console.log("");
    console.log("Errors:");
    for (const error of report.errors) {
      console.log(`- ${error}`);
    }
  }
}

async function jobSearch(): Promise<void> {
  const db = openDatabase();
  try {
    const config = loadDiscoveryConfig();
    const ycCompanies = await fetchYcOssHiringCompanies();
    await printBraveJobSearch(db, ycCompanies, config);
  } finally {
    db.close();
  }
}

async function printBraveJobSearch(
  db: ReturnType<typeof openDatabase>,
  ycCompanies: Awaited<ReturnType<typeof fetchYcOssHiringCompanies>>,
  config: ReturnType<typeof loadDiscoveryConfig>,
): Promise<void> {
  const fromCacheOnly = process.argv.includes("--from-cache");
  const client = createSearchClientFromEnv({ count: config.searchResultCount });
  if (!client && !fromCacheOnly) {
    throw new Error("Search API key is not configured.");
  }
  const report = await runJobDiscovery(db, ycCompanies, client, { config, fromCacheOnly });

  console.log("");
  console.log("Supplemental Brave Search discovery");
  console.log(
    `Search API: requests ${report.requests}, cache hits ${report.cachedHits}, estimated cost $${report.estimatedCostUsd.toFixed(3)}, budget ${config.searchBudget}.`,
  );
  console.log(
    `Jobs: ${report.openJobs.length} open, ${report.completeDescriptions} with complete descriptions, ${report.matchingJobs.length} meeting location and employment criteria.`,
  );
  console.log(
    `Changes: ${report.newJobs} new, ${report.updatedJobs} updated, ${report.duplicateJobs} duplicates, ${report.closedJobs} closed, ${report.expiredOrInvalid} invalid or expired.`,
  );
  console.log(
    `Companies stored: ${report.companiesStored}. ATS boards stored: ${report.atsBoardsStored}. YC affiliation: ${report.ycConfirmed} confirmed, ${report.ycUnconfirmed} unconfirmed, ${report.ycUnknown} unknown.`,
  );
  console.log("");
  console.log("Open jobs");
  for (const job of report.openJobs) {
    console.log(`- ${describeJob(job)}`);
  }
  if (report.errors.length > 0) {
    console.log("");
    console.log("Errors:");
    for (const error of report.errors) {
      console.log(`- ${error}`);
    }
  }
}

function printJobGroup(
  label: string,
  jobs: Array<{
    companyName: string;
    title: string;
    url: string;
    location: string | null;
    ycName: string | null;
  }>,
): void {
  console.log("");
  console.log(label);
  if (jobs.length === 0) {
    console.log("- none");
    return;
  }
  for (const job of jobs) {
    const yc = job.ycName ? ` | YC: ${job.ycName}` : "";
    console.log(`- ${job.companyName} | ${job.title} | ${job.location ?? "location unknown"} | ${job.url}${yc}`);
  }
}

const command = process.argv[2] ?? "jobs";
if (command === "jobs") {
  jobs().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Job discovery failed.";
    console.error(message);
    process.exit(1);
  });
} else if (command === "job-search") {
  jobSearch().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Job search failed.";
    console.error(message);
    process.exit(1);
  });
} else if (command === "hn") {
  hnJobs().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Hacker News discovery failed.";
    console.error(message);
    process.exit(1);
  });
} else if (command !== "discover") {
  console.error(
    "Usage: node dist/cli.js jobs|hn|job-search|discover [--brave] [--startup-jobs-only] [--from-cache] [--source yc-oss|manual] [--companies path] [--limit n] [--offset n] [--refresh]",
  );
  process.exit(1);
} else {
  discover().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Discovery failed.";
    console.error(message);
    process.exit(1);
  });
}
