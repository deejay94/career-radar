import type { DatabaseSync } from "node:sqlite";
import { loadDiscoveryConfig, type DiscoveryConfig } from "./discoveryConfig.js";
import type { CompanyInput } from "./importCompanies.js";
import { jobHasCompleteDescription, listJobs, markJobClosed, persistRetrievedJob, type StoredJob } from "./persistJobs.js";
import type { SafeFetchOptions } from "./http.js";
import {
  STARTUP_JOBS_PROVIDER,
  STARTUP_JOBS_STALE_MS,
  createStartupJobsClient,
  isRelevantEngineeringJob,
  startupJobToRetrieved,
  startupJobsApiKeyFromEnv,
  type StartupJobsQuery,
} from "./startupJobs.js";

export type StartupJobsDiscoveryOptions = SafeFetchOptions & {
  now?: Date;
  config?: DiscoveryConfig;
  apiKey?: string | null;
  refreshKnownJobs?: boolean;
};

export type StartupJobsDiscoveryReport = {
  queries: string[];
  requests: number;
  estimatedCostUsd: number;
  rawResults: number;
  relevant: number;
  retrieved: number;
  completeDescriptions: number;
  newJobs: number;
  updatedJobs: number;
  duplicateJobs: number;
  closedJobs: number;
  deletedStaleJobs: number;
  skippedIrrelevant: number;
  openJobs: StoredJob[];
  matchingJobs: StoredJob[];
  companiesStored: number;
  ycConfirmed: number;
  ycUnconfirmed: number;
  ycUnknown: number;
  companyStageUnknown: number;
  errors: string[];
};

export function buildStartupJobsQueries(config: DiscoveryConfig = loadDiscoveryConfig()): StartupJobsQuery[] {
  const queries: StartupJobsQuery[] = [];
  for (const title of config.titles) {
    queries.push({ q: title, country: "US", workplaceType: "remote", limit: 50 });
  }
  queries.push(
    { q: "Washington DC", country: "US", limit: 50 },
    { q: "Washington, DC", country: "US", workplaceType: "hybrid", limit: 50 },
    { q: "engineer", country: "US", workplaceType: "remote", employmentType: "contractor", limit: 50 },
    { q: "engineer", country: "US", workplaceType: "remote", employmentType: "internship", limit: 50 },
    { q: "software engineer", country: "US", workplaceType: "hybrid", limit: 50 },
  );
  return queries;
}

export async function runStartupJobsDiscovery(
  db: DatabaseSync,
  ycCompanies: CompanyInput[],
  options: StartupJobsDiscoveryOptions = {},
): Promise<StartupJobsDiscoveryReport> {
  const now = options.now ?? new Date();
  const config = options.config ?? loadDiscoveryConfig();
  const apiKey = options.apiKey === undefined ? startupJobsApiKeyFromEnv() : options.apiKey;
  if (!config.startupJobsEnabled) {
    throw new Error("Startup.jobs discovery is disabled.");
  }
  if (config.wellfoundEnabled) {
    throw new Error("Wellfound automation stays disabled.");
  }
  if (!apiKey) {
    throw new Error("Startup.jobs API key is not configured. Create a free key at https://startup.jobs/account/api_keys.");
  }

  const client = createStartupJobsClient({ ...options, apiKey });
  const queries = buildStartupJobsQueries(config);
  const started = now.toISOString();
  const runId = startRun(db, started);
  const errors: string[] = [];
  const seenIds = new Set<string>();
  let rawResults = 0;
  let relevant = 0;
  let skippedIrrelevant = 0;
  let newJobs = 0;
  let updatedJobs = 0;
  let duplicateJobs = 0;
  let closedJobs = 0;
  const usedQueries: string[] = [];

  if (options.refreshKnownJobs !== false) {
    const refresh = await refreshKnownStartupJobs(db, ycCompanies, client, seenIds, {
      ...options,
      now,
      config,
    });
    closedJobs += refresh.closed;
    updatedJobs += refresh.updated;
    errors.push(...refresh.errors);
  }

  try {
    if (client.requests < config.startupJobsRequestBudget) {
      await client.listRoles();
      usedQueries.push("GET /v1/roles");
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "Startup.jobs roles request failed.");
  }

  for (const query of queries) {
    if (client.requests >= config.startupJobsRequestBudget) {
      break;
    }
    const label = describeQuery(query);
    usedQueries.push(label);
    try {
      const page = await client.listJobs(query);
      rawResults += page.data.length;
      for (const job of page.data) {
        const retrieved = startupJobToRetrieved(job);
        if (!isRelevantEngineeringJob({ title: job.title, description: retrieved.description, roles: job.roles }, config.titles)) {
          skippedIrrelevant += 1;
          continue;
        }
        relevant += 1;
        if (seenIds.has(retrieved.externalId ?? retrieved.canonicalUrl)) {
          duplicateJobs += 1;
          continue;
        }
        seenIds.add(retrieved.externalId ?? retrieved.canonicalUrl);
        const persisted = persistRetrievedJob(db, retrieved, ycCompanies, {
          now,
          discoverySource: STARTUP_JOBS_PROVIDER,
          allowedEmploymentTypes: config.employmentTypes,
        });
        if (persisted.created) newJobs += 1;
        if (persisted.updated) updatedJobs += 1;
        if (!persisted.created && !persisted.updated) duplicateJobs += 1;
      }
    } catch (error) {
      errors.push(`${label}: ${error instanceof Error ? error.message : "request failed"}`);
    }
  }

  const deletedStaleJobs = deleteStaleStartupJobs(db, now);
  const openJobs = listJobs(db).filter((job) => job.postingStatus === "open");
  const matchingJobs = openJobs.filter(
    (job) => job.locationEligibility === "meets" && job.employmentEligibility === "meets",
  );
  const companiesStored = Number(
    (db.prepare("SELECT COUNT(*) AS count FROM companies").get() as { count: number }).count,
  );

  const report: StartupJobsDiscoveryReport = {
    queries: usedQueries,
    requests: client.requests,
    estimatedCostUsd: 0,
    rawResults,
    relevant,
    retrieved: relevant,
    completeDescriptions: openJobs.filter(jobHasCompleteDescription).length,
    newJobs,
    updatedJobs,
    duplicateJobs,
    closedJobs,
    deletedStaleJobs,
    skippedIrrelevant,
    openJobs,
    matchingJobs,
    companiesStored,
    ycConfirmed: openJobs.filter((job) => job.ycAffiliation === "confirmed").length,
    ycUnconfirmed: openJobs.filter((job) => job.ycAffiliation === "unconfirmed").length,
    ycUnknown: openJobs.filter((job) => job.ycAffiliation === "unknown").length,
    companyStageUnknown: openJobs.filter((job) => !job.companyStage).length,
    errors,
  };

  finishRun(db, runId, errors.length > 0 ? "completed_with_errors" : "completed", report);
  return report;
}

async function refreshKnownStartupJobs(
  db: DatabaseSync,
  ycCompanies: CompanyInput[],
  client: ReturnType<typeof createStartupJobsClient>,
  seenIds: Set<string>,
  options: StartupJobsDiscoveryOptions & { now: Date; config: DiscoveryConfig },
): Promise<{ closed: number; updated: number; errors: string[] }> {
  let closed = 0;
  let updated = 0;
  const errors: string[] = [];
  const known = listJobs(db)
    .filter(
      (job) =>
        job.postingStatus === "open" &&
        job.provider === STARTUP_JOBS_PROVIDER &&
        job.externalId &&
        !seenIds.has(job.externalId),
    )
    .sort((left, right) => left.lastSeen.localeCompare(right.lastSeen));

  for (const job of known) {
    if (client.requests >= options.config.startupJobsRequestBudget) {
      break;
    }
    try {
      const payload = await client.getJob(job.externalId ?? "");
      const retrieved = startupJobToRetrieved(payload);
      const persisted = persistRetrievedJob(db, retrieved, ycCompanies, {
        now: options.now,
        discoverySource: STARTUP_JOBS_PROVIDER,
        allowedEmploymentTypes: options.config.employmentTypes,
      });
      if (persisted.updated) updated += 1;
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error ? Number(error.status) : undefined;
      if (status === 404) {
        markJobClosed(db, job.id, options.now);
        closed += 1;
        continue;
      }
      errors.push(`${job.canonicalUrl}: ${error instanceof Error ? error.message : "refresh failed"}`);
    }
  }
  return { closed, updated, errors };
}

export function deleteStaleStartupJobs(db: DatabaseSync, now = new Date()): number {
  const cutoff = new Date(now.getTime() - STARTUP_JOBS_STALE_MS).toISOString();
  const stale = listJobs(db).filter(
    (job) => job.discoverySource === STARTUP_JOBS_PROVIDER && job.lastSeen < cutoff,
  );
  for (const job of stale) {
    db.prepare("DELETE FROM jobs WHERE id = ?").run(job.id);
  }
  return stale.length;
}

function describeQuery(query: StartupJobsQuery): string {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.role) params.set("role", query.role);
  if (query.country) params.set("country", query.country);
  if (query.workplaceType) params.set("workplace_type", query.workplaceType);
  if (query.employmentType) params.set("employment_type", query.employmentType);
  return `GET /v1/jobs?${params.toString()}`;
}

function startRun(db: DatabaseSync, startedAt: string): number {
  const result = db
    .prepare("INSERT INTO runs (stage, started_at, status) VALUES (?, ?, ?)")
    .run("startup-jobs-discovery", startedAt, "running");
  return Number(result.lastInsertRowid);
}

function finishRun(db: DatabaseSync, runId: number, status: string, report: StartupJobsDiscoveryReport): void {
  db.prepare("UPDATE runs SET finished_at = ?, status = ?, counts_json = ?, errors_json = ? WHERE id = ?").run(
    new Date().toISOString(),
    status,
    JSON.stringify({
      requests: report.requests,
      estimatedCostUsd: report.estimatedCostUsd,
      newJobs: report.newJobs,
      updatedJobs: report.updatedJobs,
      closedJobs: report.closedJobs,
      deletedStaleJobs: report.deletedStaleJobs,
      openJobs: report.openJobs.length,
    }),
    JSON.stringify(report.errors),
    runId,
  );
}
