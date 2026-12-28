import type { DatabaseSync } from "node:sqlite";
import { detectAts } from "./ats.js";
import { loadDiscoveryConfig, type DiscoveryConfig } from "./discoveryConfig.js";
import type { CompanyInput } from "./importCompanies.js";
import { jobHasCompleteDescription, listJobs, markJobClosed, persistRetrievedJob, type StoredJob } from "./persistJobs.js";
import { retrieveJobPosting } from "./retrieveJob.js";
import { isRelevantEngineeringJob } from "./roleRelevance.js";
import type { SafeFetchOptions } from "./http.js";
import {
  fetchHnTopLevelComments,
  findLatestHnThreads,
  HN_PROVIDER,
  type HnItem,
} from "./hnApi.js";
import { hnPostToRetrieved, parseHnComment } from "./hnParse.js";

export type HnDiscoveryOptions = SafeFetchOptions & {
  now?: Date;
  config?: DiscoveryConfig;
  verifyAts?: boolean;
};

export type HnDiscoveryReport = {
  requests: number;
  estimatedCostUsd: number;
  hiringThreadId: number | null;
  hiringThreadTitle: string | null;
  freelancerThreadId: number | null;
  freelancerThreadTitle: string | null;
  comments: number;
  relevant: number;
  skippedIrrelevant: number;
  skippedSeekingWork: number;
  newJobs: number;
  updatedJobs: number;
  duplicateJobs: number;
  verifiedActive: number;
  recentlyPosted: number;
  completeDescriptions: number;
  openJobs: StoredJob[];
  matchingJobs: StoredJob[];
  earlyStageEvidence: number;
  hiringContacts: number;
  founderContacts: number;
  errors: string[];
};

export async function runHnDiscovery(
  db: DatabaseSync,
  ycCompanies: CompanyInput[],
  options: HnDiscoveryOptions = {},
): Promise<HnDiscoveryReport> {
  const now = options.now ?? new Date();
  const config = options.config ?? loadDiscoveryConfig();
  if (!config.hackerNewsEnabled) {
    throw new Error("Hacker News discovery is disabled.");
  }
  if (config.wellfoundEnabled) {
    throw new Error("Wellfound automation stays disabled.");
  }

  const started = now.toISOString();
  const runId = startRun(db, started);
  const errors: string[] = [];
  let requests = 0;
  let comments = 0;
  let relevant = 0;
  let skippedIrrelevant = 0;
  let skippedSeekingWork = 0;
  let newJobs = 0;
  let updatedJobs = 0;
  let duplicateJobs = 0;
  let verifiedActive = 0;

  const threads = await findLatestHnThreads(options);
  requests += threads.requests;
  if (!threads.hiring) {
    errors.push("Latest Hacker News Who is hiring thread was not found.");
  }

  const existingUrls = new Set(listJobs(db).map((job) => job.canonicalUrl));
  const existingAts = new Set(
    listJobs(db)
      .filter((job) => job.provider && job.provider !== HN_PROVIDER)
      .map((job) => job.canonicalUrl),
  );

  const sources: Array<{ thread: HnItem; kind: "hiring" | "freelancer" }> = [];
  if (threads.hiring) sources.push({ thread: threads.hiring, kind: "hiring" });
  if (threads.freelancer) sources.push({ thread: threads.freelancer, kind: "freelancer" });
  else errors.push("Latest Hacker News Freelancer thread was not found.");

  for (const source of sources) {
    const fetched = await fetchHnTopLevelComments(source.thread, options);
    requests += fetched.requests;
    comments += fetched.comments.length;
    for (const comment of fetched.comments) {
      const parsed = parseHnComment(comment, source.kind);
      if (!parsed) {
        const existing = listJobs(db).find(
          (job) => job.provider === HN_PROVIDER && job.externalId === String(comment.id) && job.postingStatus === "open",
        );
        if (existing) {
          markJobClosed(db, existing.id, now);
        }
        skippedIrrelevant += 1;
        continue;
      }
      if (parsed.seekingWork) {
        skippedSeekingWork += 1;
        continue;
      }
      if (!isRelevantEngineeringJob({ title: parsed.title, description: parsed.description }, config.titles)) {
        skippedIrrelevant += 1;
        continue;
      }
      relevant += 1;
      const retrieved = hnPostToRetrieved(comment, parsed);
      if (parsed.atsUrl && (existingUrls.has(parsed.atsUrl) || existingAts.has(parsed.atsUrl))) {
        duplicateJobs += 1;
        continue;
      }

      if ((options.verifyAts ?? config.hackerNewsVerifyAts) && parsed.atsUrl && detectAts(parsed.atsUrl)) {
        try {
          const verified = await retrieveJobPosting(
            { companyName: parsed.companyName, title: parsed.title, url: parsed.atsUrl },
            options,
          );
          requests += 1;
          if (verified.postingStatus === "open" && !verified.retrievalError) {
            retrieved.verificationStatus = "verified_active";
            verifiedActive += 1;
          }
        } catch (error) {
          errors.push(`${parsed.atsUrl}: ${error instanceof Error ? error.message : "ATS verification failed"}`);
        }
      }

      const persisted = persistRetrievedJob(db, retrieved, ycCompanies, {
        now,
        discoverySource: HN_PROVIDER,
        allowedEmploymentTypes: config.employmentTypes,
      });
      existingUrls.add(persisted.job.canonicalUrl);
      if (persisted.created) newJobs += 1;
      else if (persisted.updated) updatedJobs += 1;
      else duplicateJobs += 1;
    }
  }

  const openJobs = listJobs(db).filter((job) => job.postingStatus === "open");
  const hnJobs = openJobs.filter((job) => job.provider === HN_PROVIDER);
  const matchingJobs = hnJobs.filter(
    (job) => job.locationEligibility === "meets" && job.employmentEligibility === "meets",
  );
  const report: HnDiscoveryReport = {
    requests,
    estimatedCostUsd: 0,
    hiringThreadId: threads.hiring?.id ?? null,
    hiringThreadTitle: threads.hiring?.title ?? null,
    freelancerThreadId: threads.freelancer?.id ?? null,
    freelancerThreadTitle: threads.freelancer?.title ?? null,
    comments,
    relevant,
    skippedIrrelevant,
    skippedSeekingWork,
    newJobs,
    updatedJobs,
    duplicateJobs,
    verifiedActive,
    recentlyPosted: hnJobs.filter((job) => job.verificationStatus !== "verified_active").length,
    completeDescriptions: hnJobs.filter(jobHasCompleteDescription).length,
    openJobs: hnJobs,
    matchingJobs,
    earlyStageEvidence: hnJobs.filter((job) => Boolean(job.companyStage)).length,
    hiringContacts: hnJobs.filter((job) => Boolean(job.hiringContact)).length,
    founderContacts: hnJobs.filter((job) => Boolean(job.founderContact)).length,
    errors,
  };
  finishRun(db, runId, errors.length > 0 ? "completed_with_errors" : "completed", report);
  return report;
}

function startRun(db: DatabaseSync, startedAt: string): number {
  const result = db
    .prepare("INSERT INTO runs (stage, started_at, status) VALUES (?, ?, ?)")
    .run("hn-discovery", startedAt, "running");
  return Number(result.lastInsertRowid);
}

function finishRun(db: DatabaseSync, runId: number, status: string, report: HnDiscoveryReport): void {
  db.prepare("UPDATE runs SET finished_at = ?, status = ?, counts_json = ?, errors_json = ? WHERE id = ?").run(
    new Date().toISOString(),
    status,
    JSON.stringify({
      requests: report.requests,
      newJobs: report.newJobs,
      duplicateJobs: report.duplicateJobs,
      verifiedActive: report.verifiedActive,
      openJobs: report.openJobs.length,
    }),
    JSON.stringify(report.errors),
    runId,
  );
}
