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
import { listOpenJobs, renormalizeStoredJobs } from "./persistJobs.js";
import { fetchYcOssHiringCompanies, selectHiringSample } from "./ycOss.js";
import { DEFAULT_QUALIFY_SEARCH_BUDGET, PHASE_3A_SAMPLE, runCompanyQualification } from "./companyEnrich.js";
import {
  CHECKPOINT_JOBS,
  careerCategories,
  compareCategoryOpportunities,
  compareOpportunities,
  DEFAULT_EVALUATION_BUDGET_USD,
  evaluateJobs,
  selectCheckpointJobs,
  selectRemainingEvaluationJobs,
  type EvaluatedJob,
  type MatchReport,
} from "./jobMatch.js";
import { loadMatchingProfile } from "./matchingProfile.js";
import { createLlmClient, loadLlmConfig } from "./llmClient.js";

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

async function qualify(): Promise<void> {
  const db = openDatabase();
  try {
    const ycCompanies = await fetchYcOssHiringCompanies();
    const searchBudget = Number(
      argValue("--search-budget") ?? process.env.COMPANY_QUALIFY_SEARCH_BUDGET ?? DEFAULT_QUALIFY_SEARCH_BUDGET,
    );
    const searchClient = createSearchClientFromEnv();
    const sampleOnly = process.argv.includes("--sample");
    const report = await runCompanyQualification(db, {
      ycCompanies,
      searchClient,
      searchBudget: Number.isFinite(searchBudget) ? searchBudget : DEFAULT_QUALIFY_SEARCH_BUDGET,
      refresh: process.argv.includes("--refresh"),
      qualifyAll: !sampleOnly,
      sampleNames: sampleOnly ? [...PHASE_3A_SAMPLE] : undefined,
    });

    console.log(sampleOnly ? "Phase 3A company qualification sample" : "Company qualification");
    console.log(
      `Repaired HN jobs: ${report.repairedHnJobs}. Relinked jobs: ${report.relinkedJobs}. Companies created: ${report.companiesCreated}.`,
    );
    console.log(
      `Research: ${report.researched} researched, ${report.cached} cached, ${report.websiteFetches} official website fetches.`,
    );
    console.log(
      `Brave Search: requests ${report.searchRequests}, cache hits ${report.searchCacheHits}, estimated cost $${report.estimatedCostUsd.toFixed(3)}, budget ${Number.isFinite(searchBudget) ? searchBudget : DEFAULT_QUALIFY_SEARCH_BUDGET}.`,
    );
    console.log("");
    for (const company of report.companies) {
      console.log(`- ${company.name}`);
      console.log(
        `  classification: ${company.qualification} | type: ${company.companyType} | stage: ${company.fundingStage ?? "unknown"} (${company.fundingStageStatus}${company.historicalFundingStage ? `, historical ${company.historicalFundingStage}` : ""}) | size: ${company.employeeRange ?? company.employeeCount ?? "unknown"} | YC: ${company.ycAffiliation} | AI: ${company.buildsAiProducts == null ? "unknown" : company.buildsAiProducts ? "yes" : "no"} | confidence: ${company.confidence}`,
      );
      console.log(
        `  field confidence: identity ${company.fieldConfidences.identity}, stage ${company.fieldConfidences.fundingStage}, headcount ${company.fieldConfidences.headcount}, type ${company.fieldConfidences.companyType}`,
      );
      console.log(`  website: ${company.website ?? "unknown"} | identity verified: ${company.identityVerified ? "yes" : "no"} | founded: ${company.foundingYear ?? "unknown"} | industry: ${company.industry ?? "unknown"}`);
      console.log(`  hiring contact: ${company.hiringContact ?? "unknown"} | founder contact: ${company.founderContact ?? "unknown"}`);
      console.log(`  evidence: ${company.evidence.map((item) => `${item.field}=${item.value} (${item.sourceUrl ?? "local"})`).join("; ") || "none"}`);
      console.log(`  open roles: ${company.openRoles.map((role) => `${role.title} [${role.verificationStatus ?? "unspecified"}] ${role.url}`).join("; ") || "none"}`);
      console.log(`  uncertainties: ${company.uncertainties.join("; ") || "none"}`);
    }
    if (report.errors.length > 0) {
      console.log("");
      console.log("Errors:");
      for (const error of report.errors) {
        console.log(`- ${error}`);
      }
    }
  } finally {
    db.close();
  }
}

async function evaluate(): Promise<void> {
  const db = openDatabase();
  try {
    const loaded = loadMatchingProfile();
    const config = loadLlmConfig();
    if (!config) {
      throw new Error("LLM API key is not configured. Set LLM_API_KEY, OPENAI_API_KEY, or XAI_API_KEY.");
    }
    renormalizeStoredJobs(db);
    const checkpointJobs = selectCheckpointJobs(db);
    if (checkpointJobs.length !== CHECKPOINT_JOBS.length) {
      throw new Error(`Expected ${CHECKPOINT_JOBS.length} checkpoint jobs, found ${checkpointJobs.length}.`);
    }
    const budgetUsd = Number(process.env.EVALUATION_BUDGET_USD ?? DEFAULT_EVALUATION_BUDGET_USD);
    const client = createLlmClient(config);
    const refresh = process.argv.includes("--refresh");
    console.log("Phase 3B AI job matching");
    console.log(`Profile source: ${loaded.source}. Model: ${config.model}. Budget: $${budgetUsd.toFixed(2)}.`);
    const checkpoint = await evaluateJobs(db, {
      client,
      jobs: checkpointJobs,
      profile: loaded.profile,
      profileVersion: loaded.version,
      refresh,
      budgetUsd,
    });
    printCheckpointReport(db, checkpoint);
    const checkpointPassed =
      checkpoint.failed === 0 &&
      checkpoint.jobs.every((item) => item.evaluation) &&
      checkpoint.skippedForBudget === 0;
    if (!checkpointPassed) {
      console.log("");
      console.log("Checkpoint evaluations did not all pass automated evidence validation. Remaining jobs were not scored.");
      printUsageSummary(checkpoint);
      return;
    }

    const remainingBudget = Math.max(0, budgetUsd - checkpoint.estimatedCostUsd);
    const remainingJobs = selectRemainingEvaluationJobs(
      db,
      checkpointJobs.map((job) => job.id),
    );
    console.log("");
    console.log(
      `Checkpoint evidence validation passed. Scoring ${remainingJobs.length} remaining eligible or potentially eligible jobs with $${remainingBudget.toFixed(4)} left in the budget.`,
    );
    const remaining = await evaluateJobs(db, {
      client,
      jobs: remainingJobs,
      profile: loaded.profile,
      profileVersion: loaded.version,
      refresh,
      budgetUsd: remainingBudget,
    });
    printFullReport(combineReports(checkpoint, remaining, budgetUsd));
  } finally {
    db.close();
  }
}

function printCheckpointReport(db: ReturnType<typeof openDatabase>, report: MatchReport): void {
  console.log(
    `Checkpoint evaluations: ${report.evaluated} new, ${report.cached} cached, ${report.failed} failed. Estimated model cost $${report.estimatedCostUsd.toFixed(4)}.`,
  );
  for (const item of report.jobs) {
    printEvaluatedJob(db, item);
  }
}

function printFullReport(report: MatchReport): void {
  const evaluated = report.jobs.filter((item) => item.evaluation);
  const recommended = evaluated.filter((item) => item.recommended).sort(compareOpportunities);
  console.log("");
  console.log("Evaluation report");
  console.log(`Total jobs evaluated: ${evaluated.length}`);
  console.log(`Cached evaluations: ${report.cached}`);
  console.log(`Evaluation failures: ${report.failed}`);
  console.log(`Skipped because the budget was reached: ${report.skippedForBudget}`);
  console.log(`Budget reached: ${report.budgetReached ? "yes" : "no"}`);
  printUsageSummary(report);

  for (const category of [
    ["fde", "Forward Deployed Engineer"],
    ["product", "Product Engineer"],
    ["ai", "Practical AI experience"],
  ] as const) {
    const categorySort = compareCategoryOpportunities(category[0]);
    const matches = recommended
      .filter((item) => careerCategories({ title: item.job.title, evaluation: item.evaluation }).includes(category[0]))
      .sort(categorySort);
    console.log("");
    console.log(`Recommended ${category[1]} opportunities: ${matches.length}`);
    for (const item of matches.slice(0, 10)) {
      printRankedJob(item);
    }
    console.log(`Top 10 ${category[1]} opportunities:`);
    const top = evaluated
      .filter((item) => careerCategories({ title: item.job.title, evaluation: item.evaluation }).includes(category[0]))
      .sort(categorySort)
      .slice(0, 10);
    for (const item of top) {
      printRankedJob(item);
    }
  }

  const startupMatches = recommended.filter(
    (item) => item.companyQualification === "primary" || item.companyQualification === "likely_primary",
  );
  console.log("");
  console.log(`Primary and Likely Primary startup matches: ${startupMatches.length}`);
  for (const item of startupMatches.sort(compareOpportunities)) {
    printRankedJob(item);
  }

  for (const workplace of ["remote", "hybrid", "onsite"] as const) {
    const matches = recommended.filter((item) => item.job.remoteEligibility === workplace);
    console.log("");
    console.log(`${workplace} recommendations: ${matches.length}`);
    for (const item of matches.sort(compareOpportunities).slice(0, 10)) {
      printRankedJob(item);
    }
  }

  const contracts = evaluated.filter((item) => item.job.employmentType === "contract").sort(compareOpportunities);
  console.log("");
  console.log(`Relevant contract opportunities: ${contracts.length}`);
  for (const item of contracts.slice(0, 10)) {
    printRankedJob(item);
  }

  const accessible = evaluated.filter((item) => !item.recommended).sort(compareOpportunities);
  console.log("");
  console.log(`Below-threshold opportunities still available: ${accessible.length}`);
  for (const item of accessible.slice(0, 15)) {
    printRankedJob(item);
  }

  const failures = report.jobs.filter((item) => item.error);
  console.log("");
  console.log(`Evaluation failures: ${failures.length}`);
  for (const item of failures) {
    console.log(`- ${item.job.companyName} | ${item.job.title}: ${item.error}`);
  }
}

function printEvaluatedJob(db: ReturnType<typeof openDatabase>, item: EvaluatedJob): void {
  const company = db.prepare("SELECT qualification, funding_stage, funding_stage_status, employee_range, company_type, confidence FROM companies WHERE id = ?").get(item.job.companyId) as
    | Record<string, unknown>
    | undefined;
  console.log("");
  console.log(`- ${item.job.companyName} | ${item.job.title}`);
  console.log(`  url: ${item.job.canonicalUrl}`);
  console.log(
    `  eligibility: location ${item.job.locationEligibility}, employment ${item.job.employmentEligibility}, workplace ${item.job.remoteEligibility} (${item.workplacePreference}), verification ${item.job.verificationStatus ?? "unspecified"}`,
  );
  console.log(
    `  company: ${company?.qualification ?? "unknown"} | type ${company?.company_type ?? "unknown"} | stage ${company?.funding_stage ?? "unknown"} (${company?.funding_stage_status ?? "unknown"}) | size ${company?.employee_range ?? "unknown"}`,
  );
  if (!item.evaluation) {
    console.log(`  evaluation error: ${item.error}`);
    return;
  }
  console.log(
    `  scores: candidate fit ${item.evaluation.candidateFitScore}, FDE ${item.evaluation.fdeAlignmentScore}, product ${item.evaluation.productAlignmentScore}, AI ${item.evaluation.aiAlignmentScore}`,
  );
  console.log(`  default recommendation: ${item.recommended ? "yes" : "no"} (${item.recommendationReason})`);
  console.log(`  still accessible as: ${item.accessReasons.join("; ")}`);
  console.log(`  matching qualifications: ${item.evaluation.matchingQualifications.map((claim) => claim.claim).join("; ") || "none"}`);
  console.log(
    `  gaps: ${item.evaluation.qualificationGaps.map((gap) => `${gap.kind}: ${gap.claim}`).join("; ") || "none"}`,
  );
  console.log(`  transferable skills: ${item.evaluation.transferableSkills.map((claim) => claim.claim).join("; ") || "none"}`);
  console.log(`  career benefits: ${item.evaluation.careerBenefits.map((claim) => claim.claim).join("; ") || "none"}`);
  console.log(`  reasons to apply: ${item.evaluation.reasonsToApply.map((claim) => claim.claim).join("; ") || "none"}`);
  console.log(`  concerns: ${item.evaluation.concerns.join("; ") || "none"}`);
  console.log(`  eligibility flags: ${item.evaluation.eligibilityFlags.join("; ") || "none"}`);
  console.log(
    `  tokens: prompt ${item.usage.promptTokens ?? "unknown"}, completion ${item.usage.completionTokens ?? "unknown"}. Confidence: ${item.evaluation.confidence}. Cached: ${item.cached ? "yes" : "no"}. Cost: $${item.usage.estimatedCostUsd.toFixed(4)}.`,
  );
}

function printRankedJob(item: EvaluatedJob): void {
  if (!item.evaluation) {
    return;
  }
  console.log(
    `- ${item.job.companyName} | ${item.job.title} | fit ${item.evaluation.candidateFitScore} | FDE ${item.evaluation.fdeAlignmentScore} | product ${item.evaluation.productAlignmentScore} | AI ${item.evaluation.aiAlignmentScore} | ${item.job.remoteEligibility} | ${item.companyQualification ?? "unknown"} | ${item.recommended ? "recommended" : item.accessReasons.join(", ")}`,
  );
}

function printUsageSummary(report: MatchReport): void {
  console.log(
    `Token usage: prompt ${report.promptTokens}, completion ${report.completionTokens}. Total API cost: $${report.estimatedCostUsd.toFixed(4)}.`,
  );
}

function combineReports(checkpoint: MatchReport, remaining: MatchReport, budgetUsd: number): MatchReport {
  return {
    profileSource: checkpoint.profileSource,
    model: checkpoint.model,
    evaluated: checkpoint.evaluated + remaining.evaluated,
    cached: checkpoint.cached + remaining.cached,
    failed: checkpoint.failed + remaining.failed,
    skippedForBudget: checkpoint.skippedForBudget + remaining.skippedForBudget,
    budgetUsd,
    budgetReached: checkpoint.budgetReached || remaining.budgetReached,
    promptTokens: checkpoint.promptTokens + remaining.promptTokens,
    completionTokens: checkpoint.completionTokens + remaining.completionTokens,
    estimatedCostUsd: Number((checkpoint.estimatedCostUsd + remaining.estimatedCostUsd).toFixed(6)),
    jobs: [...checkpoint.jobs, ...remaining.jobs],
  };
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
} else if (command === "qualify") {
  qualify().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Company qualification failed.";
    console.error(message);
    process.exit(1);
  });
} else if (command === "evaluate") {
  evaluate().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Job evaluation failed.";
    console.error(message);
    process.exit(1);
  });
} else if (command !== "discover") {
  console.error(
    "Usage: node dist/cli.js jobs|hn|job-search|qualify|evaluate|discover [--brave] [--startup-jobs-only] [--from-cache] [--search-budget n] [--sample] [--source yc-oss|manual] [--companies path] [--limit n] [--offset n] [--refresh]",
  );
  process.exit(1);
} else {
  discover().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Discovery failed.";
    console.error(message);
    process.exit(1);
  });
}
