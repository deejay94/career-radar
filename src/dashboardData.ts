import type { DatabaseSync } from "node:sqlite";
import { listApplicationStates, type ApplicationStatus } from "./applicationState.js";
import {
  careerCategories,
  compareCategoryOpportunities,
  loadStoredEvaluatedOpportunities,
  type EvaluatedJob,
} from "./jobMatch.js";
import type { CandidateProfile } from "./getCandidateProfile.js";
import { loadMatchingProfile } from "./matchingProfile.js";
import { STARTUP_JOBS_ATTRIBUTION, STARTUP_JOBS_PROVIDER } from "./startupJobs.js";

export type DashboardTab = "fde" | "product" | "ai";
export type DashboardView = "tab" | "saved" | "applied" | "all";

export type DashboardCard = {
  jobId: number;
  opportunityKey: string;
  title: string;
  companyName: string;
  ycBatch: string | null;
  ycAffiliation: string;
  employmentType: string;
  location: string | null;
  workplace: string;
  salary: string;
  firstSeen: string;
  candidateFit: number | null;
  tabScore: number | null;
  fdeAlignment: number | null;
  productAlignment: number | null;
  aiAlignment: number | null;
  reasonToApply: string;
  gaps: string[];
  eligibilityFlags: string[];
  applicationUrl: string;
  applicationStatus: ApplicationStatus;
  companyQualification: string;
  recommended: boolean;
  fromStartupJobs: boolean;
  attribution: string | null;
  categories: DashboardTab[];
};

export type DashboardSnapshot = {
  tab: DashboardTab;
  view: DashboardView;
  employmentType: string;
  workplace: string;
  cards: DashboardCard[];
  counts: {
    openJobs: number;
    evaluated: number;
    tabMatches: number;
    saved: number;
    applied: number;
  };
  lastRefresh: string | null;
  lastRunStatus: string | null;
  lastRunErrors: string[];
  startupJobsAttribution: string | null;
};

const TAB_SCORE: Record<DashboardTab, (item: EvaluatedJob) => number> = {
  fde: (item) => item.evaluation?.fdeAlignmentScore ?? -1,
  product: (item) => item.evaluation?.productAlignmentScore ?? -1,
  ai: (item) => item.evaluation?.aiAlignmentScore ?? -1,
};

export function parseDashboardTab(value: string | null): DashboardTab {
  if (value === "product" || value === "ai") {
    return value;
  }
  return "fde";
}

export function parseDashboardView(value: string | null): DashboardView {
  if (value === "saved" || value === "applied" || value === "all") {
    return value;
  }
  return "tab";
}

export function loadDashboardSnapshot(
  db: DatabaseSync,
  options: {
    tab?: DashboardTab;
    view?: DashboardView;
    employmentType?: string;
    workplace?: string;
    model?: string;
    profile?: CandidateProfile;
    profileVersion?: string;
  } = {},
): DashboardSnapshot {
  const tab = options.tab ?? "fde";
  const view = options.view ?? "tab";
  const employmentType = options.employmentType ?? "";
  const workplace = options.workplace ?? "";
  const loaded = options.profile
    ? { profile: options.profile, version: options.profileVersion ?? "provided" }
    : loadMatchingProfile();
  const model = options.model ?? latestEvaluationModel(db) ?? "gpt-6-luna";
  const evaluated = loadStoredEvaluatedOpportunities(db, {
    profile: loaded.profile,
    profileVersion: options.profileVersion ?? loaded.version,
    model,
  });
  const states = listApplicationStates(db);
  const cards = evaluated
    .map((item) => toCard(db, item, tab, states.get(item.job.id)?.status ?? "new"))
    .filter((card) => matchesFilters(card, { tab, view, employmentType, workplace }))
    .sort((left, right) => compareCards(left, right, tab, evaluated));

  const lastJobCheck = db.prepare("SELECT MAX(last_checked) AS last_checked FROM jobs").get() as
    | { last_checked: string | null }
    | undefined;
  const lastRun = db
    .prepare("SELECT status, finished_at, errors_json FROM runs ORDER BY id DESC LIMIT 1")
    .get() as { status: string; finished_at: string | null; errors_json: string | null } | undefined;

  return {
    tab,
    view,
    employmentType,
    workplace,
    cards,
    counts: {
      openJobs: Number((db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE posting_status = 'open'").get() as { n: number }).n),
      evaluated: evaluated.length,
      tabMatches: evaluated.filter((item) => careerCategories({ title: item.job.title, evaluation: item.evaluation }).includes(tab))
        .length,
      saved: [...states.values()].filter((state) => state.status === "saved").length,
      applied: [...states.values()].filter((state) => state.status === "applied").length,
    },
    lastRefresh: lastRun?.finished_at ?? lastJobCheck?.last_checked ?? null,
    lastRunStatus: lastRun?.status ?? null,
    lastRunErrors: parseErrors(lastRun?.errors_json ?? null),
    startupJobsAttribution: cards.some((card) => card.fromStartupJobs) ? STARTUP_JOBS_ATTRIBUTION : null,
  };
}

function toCard(
  db: DatabaseSync,
  item: EvaluatedJob,
  tab: DashboardTab,
  status: ApplicationStatus,
): DashboardCard {
  const company = item.job.companyId
    ? (db.prepare("SELECT yc_batch, qualification FROM companies WHERE id = ?").get(item.job.companyId) as
        | { yc_batch: string | null; qualification: string | null }
        | undefined)
    : undefined;
  const fromStartupJobs = item.job.discoverySource === STARTUP_JOBS_PROVIDER || item.job.provider === STARTUP_JOBS_PROVIDER;
  const salary =
    item.job.salaryText ??
    (item.job.salaryMin != null || item.job.salaryMax != null
      ? `${item.job.salaryCurrency ?? "USD"} ${item.job.salaryMin ?? "?"}-${item.job.salaryMax ?? "?"}`
      : "salary unknown");
  return {
    jobId: item.job.id,
    opportunityKey: `${item.job.id}:${item.job.splitKey}`,
    title: item.job.title,
    companyName: item.job.companyName,
    ycBatch: item.job.ycBatch ?? company?.yc_batch ?? null,
    ycAffiliation: item.job.ycAffiliation,
    employmentType: item.job.employmentType,
    location: item.job.location,
    workplace: item.job.remoteEligibility,
    salary,
    firstSeen: item.job.firstSeen,
    candidateFit: item.evaluation?.candidateFitScore ?? null,
    tabScore: item.evaluation ? TAB_SCORE[tab](item) : null,
    fdeAlignment: item.evaluation?.fdeAlignmentScore ?? null,
    productAlignment: item.evaluation?.productAlignmentScore ?? null,
    aiAlignment: item.evaluation?.aiAlignmentScore ?? null,
    reasonToApply: item.evaluation?.reasonsToApply[0]?.claim ?? "No stored reason to apply.",
    gaps: item.evaluation?.qualificationGaps.map((gap) => `${gap.kind}: ${gap.claim}`) ?? [],
    eligibilityFlags: [
      `location ${item.job.locationEligibility}`,
      `employment ${item.job.employmentEligibility}`,
      ...(item.evaluation?.eligibilityFlags ?? []),
    ],
    applicationUrl: item.job.applicationUrl,
    applicationStatus: status,
    companyQualification: item.companyQualification ?? company?.qualification ?? "unknown",
    recommended: item.recommended,
    fromStartupJobs,
    attribution: fromStartupJobs ? item.job.attribution ?? STARTUP_JOBS_ATTRIBUTION : item.job.attribution,
    categories: careerCategories({ title: item.job.title, evaluation: item.evaluation }),
  };
}

function matchesFilters(
  card: DashboardCard,
  filters: { tab: DashboardTab; view: DashboardView; employmentType: string; workplace: string },
): boolean {
  if (filters.employmentType && card.employmentType !== filters.employmentType) {
    return false;
  }
  if (filters.workplace && card.workplace !== filters.workplace) {
    return false;
  }
  if (filters.view === "saved") {
    return card.applicationStatus === "saved";
  }
  if (filters.view === "applied") {
    return card.applicationStatus === "applied";
  }
  if (card.applicationStatus === "dismissed" && filters.view !== "all") {
    return false;
  }
  if (filters.view === "all") {
    return true;
  }
  return card.categories.includes(filters.tab);
}

function compareCards(left: DashboardCard, right: DashboardCard, tab: DashboardTab, evaluated: EvaluatedJob[]): number {
  const leftItem = evaluated.find((item) => `${item.job.id}:${item.job.splitKey}` === left.opportunityKey);
  const rightItem = evaluated.find((item) => `${item.job.id}:${item.job.splitKey}` === right.opportunityKey);
  if (leftItem && rightItem) {
    return compareCategoryOpportunities(tab)(leftItem, rightItem);
  }
  return (right.tabScore ?? -1) - (left.tabScore ?? -1);
}

function latestEvaluationModel(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT model FROM job_evaluations ORDER BY evaluated_at DESC LIMIT 1").get() as
    | { model: string }
    | undefined;
  return row?.model ?? null;
}

function parseErrors(value: string | null): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [String(parsed)];
  } catch {
    return [value];
  }
}
