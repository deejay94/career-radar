import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataFile } from "./dataPath.js";
import { matchTitleFamily } from "./titleFamilies.js";

export const POSTING_WINDOW_HOURS = 48;
const POSTING_WINDOW_MS = POSTING_WINDOW_HOURS * 60 * 60 * 1000;

export type IncomingJob = {
  id: string;
  source: string;
  title: string;
  company: string;
  url: string;
  location: string;
  postedAt: string;
  excerpt: string;
  salaryMin?: number | null;
  salaryMax?: number | null;
  salaryCurrency?: string | null;
  salaryPeriod?: string | null;
};

export type StoredJob = {
  id: number;
  jobKey: string;
  source: string;
  company: string;
  title: string;
  location: string;
  postingUrl: string;
  titleFamily: string;
  postedAt: string;
  addedAt: string;
  appliedAt: string | null;
  evidence: string;
  gap: string;
  reportedPay: string | null;
};

export type JobStatusFilter = "all" | "waiting" | "applied";

const defaultDatabasePath = dataFile("jobs.sqlite");

export function matchesWorkplace(title: string, location: string): boolean {
  const place = location.trim();
  const scope = place.length > 0 ? place : title;
  if (isOutsideUnitedStates(scope)) {
    return false;
  }
  const value = `${title} ${location}`.toLowerCase();
  if (value.includes("remote")) {
    return true;
  }
  if (mentionsDistrictOfColumbia(value)) {
    return true;
  }
  if (value.includes("united states")) {
    return true;
  }
  return /\b(usa|u\.s\.a?|us)\b/.test(value);
}

export function isExcludedTitle(title: string): boolean {
  const value = title.toLowerCase();
  return /\bintern(ships?)?\b/.test(value) || /\bdesigner\b/.test(value);
}

export function isDiscoverable(title: string, location: string): boolean {
  return matchTitleFamily(title) !== null && !isExcludedTitle(title) && matchesWorkplace(title, location);
}

function mentionsDistrictOfColumbia(value: string): boolean {
  return value.includes("district of columbia") || /washington,?\s*d\.?c\.?\b/.test(value);
}

function isOutsideUnitedStates(location: string): boolean {
  const value = location.toLowerCase();
  if (value.trim().length === 0) {
    return false;
  }
  if (value.includes("united states") || mentionsDistrictOfColumbia(value)) {
    return false;
  }
  if (/\b(usa|u\.s\.a?|us|worldwide|anywhere|global|north america|americas)\b/.test(value)) {
    return false;
  }
  const remainder = value.replace(/\bremote\b/g, " ").replace(/[^a-z]+/g, " ").trim();
  return remainder.length > 0;
}

export function formatReportedPay(job: IncomingJob): string | null {
  const minimum = finiteAmount(job.salaryMin);
  const maximum = finiteAmount(job.salaryMax);
  if (minimum === null && maximum === null) {
    return null;
  }
  const range =
    minimum !== null && maximum !== null && minimum !== maximum
      ? `${compactAmount(minimum)}–${compactAmount(maximum)}`
      : compactAmount((minimum ?? maximum) as number);
  const currency = job.salaryCurrency?.trim() ?? "";
  const period = payPeriod(job.salaryPeriod);
  return [currency, range, period].filter((part) => part.length > 0).join(" ");
}

function finiteAmount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function compactAmount(amount: number): string {
  if (Math.abs(amount) < 1000) {
    return String(Math.round(amount));
  }
  const thousands = Math.round((amount / 1000) * 10) / 10;
  return `${Number.isInteger(thousands) ? String(thousands) : thousands.toFixed(1)}k`;
}

function payPeriod(period: string | null | undefined): string {
  const value = period?.trim().toLowerCase() ?? "";
  if (value === "yearly" || value === "year" || value === "annual") {
    return "/ yr";
  }
  if (value === "monthly" || value === "month") {
    return "/ mo";
  }
  if (value === "hourly" || value === "hour") {
    return "/ hr";
  }
  if (value === "weekly" || value === "week") {
    return "/ wk";
  }
  return value.length > 0 ? `/ ${value}` : "";
}

export function assessJob(
  job: IncomingJob,
  technologies: readonly string[],
  minimumBasePay?: number,
): { evidence: string; gap: string; reportedPay: string | null } {
  const haystack = `${job.title} ${job.excerpt}`.toLowerCase();
  const found = technologies.filter((technology) => haystack.includes(technology.toLowerCase()));
  const evidence =
    found.length > 0
      ? `Mentions ${found.join(", ")} from the sample profile.`
      : "No TypeScript, React, or Python mention in the title or excerpt.";
  const reportedPay = formatReportedPay(job);
  return { evidence, gap: payGap(job, reportedPay, minimumBasePay), reportedPay };
}

function payGap(job: IncomingJob, reportedPay: string | null, minimumBasePay?: number): string {
  if (!reportedPay) {
    return "Reported pay was not on the listing.";
  }
  if (minimumBasePay === undefined) {
    return "";
  }
  const currency = job.salaryCurrency?.trim().toUpperCase() ?? "";
  const period = job.salaryPeriod?.trim().toLowerCase() ?? "";
  const annualUsd = currency === "USD" && (period === "yearly" || period === "year" || period === "annual");
  if (!annualUsd) {
    return "";
  }
  const floor = finiteAmount(job.salaryMin) ?? finiteAmount(job.salaryMax);
  const ceiling = finiteAmount(job.salaryMax) ?? finiteAmount(job.salaryMin);
  if (floor === null || ceiling === null) {
    return "";
  }
  if (ceiling < minimumBasePay) {
    return `Reported pay is below the ${minimumBasePay} minimum.`;
  }
  if (floor < minimumBasePay) {
    return `The listed range starts below the ${minimumBasePay} minimum.`;
  }
  return "";
}

export function jobsPostedSince(jobs: readonly IncomingJob[], now: Date): IncomingJob[] {
  const earliest = now.getTime() - POSTING_WINDOW_MS;
  return jobs.filter((job) => {
    const posted = Date.parse(job.postedAt);
    return Number.isFinite(posted) && posted >= earliest && posted <= now.getTime() + 60_000;
  });
}

export class JobDashboard {
  private readonly db: DatabaseSync;

  constructor(databasePath = defaultDatabasePath) {
    this.db = openDatabase(databasePath);
    ensureTable(this.db);
  }

  addRecent(
    jobs: readonly IncomingJob[],
    technologies: readonly string[],
    preferredLocation: string,
    now = new Date(),
    minimumBasePay?: number,
  ): { added: number; alreadyTracked: number } {
    const db = this.db;
    try {
      const insert = db.prepare(`
        INSERT INTO dashboard_jobs (
          job_key, source, company, title, location, posting_url, title_family,
          posted_at, added_at, applied_at, evidence, gap, reported_pay
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
        ON CONFLICT(job_key) DO UPDATE SET
          company = excluded.company,
          title = excluded.title,
          location = excluded.location,
          posting_url = excluded.posting_url,
          title_family = excluded.title_family,
          posted_at = excluded.posted_at,
          evidence = excluded.evidence,
          gap = excluded.gap,
          reported_pay = excluded.reported_pay
      `);
      let added = 0;
      let alreadyTracked = 0;
      const addedAt = now.toISOString();
      for (const job of jobsPostedSince(jobs, now)) {
        const titleFamily = matchTitleFamily(job.title);
        if (!titleFamily || !isDiscoverable(job.title, job.location)) {
          continue;
        }
        const notes = assessJob(job, technologies, minimumBasePay);
        const jobKey = `${job.source}:${job.id}`;
        const existed = db
          .prepare("SELECT id, dismissed_at FROM dashboard_jobs WHERE job_key = ?")
          .get(jobKey) as { id: number; dismissed_at: string | null } | undefined;
        if (existed?.dismissed_at) {
          continue;
        }
        const result = insert.run(
          jobKey,
          job.source,
          job.company,
          job.title,
          job.location,
          job.url,
          titleFamily,
          job.postedAt,
          addedAt,
          notes.evidence,
          notes.gap,
          notes.reportedPay,
        );
        if (existed) {
          alreadyTracked += 1;
        } else if (Number(result.changes) === 1) {
          added += 1;
        }
      }
      return { added, alreadyTracked };
    } finally {
      /* The connection stays open so an in-memory database survives the next call. */
    }
  }

  list(addedOn?: string, status: JobStatusFilter = "all", role?: string): StoredJob[] {
    const db = this.db;
    try {
      const rows = db
        .prepare(
          `
          SELECT id, job_key, source, company, title, location, posting_url, title_family,
                 posted_at, added_at, applied_at, evidence, gap, reported_pay
          FROM dashboard_jobs
          WHERE dismissed_at IS NULL
            AND (? IS NULL OR substr(added_at, 1, 10) = ?)
            AND (
              ? = 'all'
              OR (? = 'waiting' AND applied_at IS NULL)
              OR (? = 'applied' AND applied_at IS NOT NULL)
            )
            AND (? IS NULL OR title_family = ?)
          ORDER BY title_family, added_at DESC, id DESC
        `,
        )
        .all(
          addedOn ?? null,
          addedOn ?? null,
          status,
          status,
          status,
          role ?? null,
          role ?? null,
        ) as DashboardRow[];
      return rows.map(toStoredJob).filter((job) => isDiscoverable(job.title, job.location));
    } finally {
      /* Connection stays open. */
    }
  }

  addedDates(): string[] {
    const db = this.db;
    try {
      const rows = db
        .prepare(
          `SELECT title, location, substr(added_at, 1, 10) AS added_on
           FROM dashboard_jobs
           WHERE dismissed_at IS NULL
           ORDER BY added_on DESC`,
        )
        .all() as { title: string; location: string; added_on: string }[];
      return [
        ...new Set(
          rows.filter((row) => isDiscoverable(row.title, row.location)).map((row) => row.added_on),
        ),
      ];
    } finally {
      /* Connection stays open. */
    }
  }

  resetReviewState(): void {
    this.db.prepare("UPDATE dashboard_jobs SET applied_at = NULL, dismissed_at = NULL").run();
  }

  findByKey(jobKey: string): (StoredJob & { dismissed: boolean }) | null {
    const row = this.db
      .prepare(
        `SELECT id, job_key, source, company, title, location, posting_url, title_family,
                posted_at, added_at, applied_at, evidence, gap, reported_pay, dismissed_at
         FROM dashboard_jobs WHERE job_key = ?`,
      )
      .get(jobKey) as (DashboardRow & { dismissed_at: string | null }) | undefined;
    if (!row) {
      return null;
    }
    return { ...toStoredJob(row), dismissed: row.dismissed_at !== null };
  }

  setApplied(id: number, applied: boolean, now = new Date()): StoredJob | null {
    const db = this.db;
    try {
      const result = db
        .prepare(
          `UPDATE dashboard_jobs
           SET applied_at = ?
           WHERE id = ?`,
        )
        .run(applied ? now.toISOString() : null, id);
      if (Number(result.changes) !== 1) {
        return null;
      }
      const row = db
        .prepare(
          `SELECT id, job_key, source, company, title, location, posting_url, title_family,
                  posted_at, added_at, applied_at, evidence, gap, reported_pay
           FROM dashboard_jobs WHERE id = ?`,
        )
        .get(id) as DashboardRow | undefined;
      return row ? toStoredJob(row) : null;
    } finally {
      /* Connection stays open. */
    }
  }

  remove(id: number, now = new Date()): boolean {
    const db = this.db;
    try {
      const result = db
        .prepare(
          `UPDATE dashboard_jobs
           SET dismissed_at = ?
           WHERE id = ? AND dismissed_at IS NULL`,
        )
        .run(now.toISOString(), id);
      return Number(result.changes) === 1;
    } finally {
      /* Connection stays open. */
    }
  }
}

type DashboardRow = {
  id: number;
  job_key: string;
  source: string;
  company: string;
  title: string;
  location: string;
  posting_url: string;
  title_family: string;
  posted_at: string;
  added_at: string;
  applied_at: string | null;
  evidence: string;
  gap: string;
  reported_pay: string | null;
};

function toStoredJob(row: DashboardRow): StoredJob {
  return {
    id: row.id,
    jobKey: row.job_key,
    source: row.source,
    company: row.company,
    title: row.title,
    location: row.location,
    postingUrl: row.posting_url,
    titleFamily: row.title_family,
    postedAt: row.posted_at,
    addedAt: row.added_at,
    appliedAt: row.applied_at,
    evidence: row.evidence,
    gap: row.gap,
    reportedPay: row.reported_pay,
  };
}

function openDatabase(databasePath: string): DatabaseSync {
  const path =
    databasePath === ":memory:" || isAbsolute(databasePath)
      ? databasePath
      : join(process.cwd(), databasePath);
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.prepare("PRAGMA busy_timeout = 5000").get();
  if (path !== ":memory:") {
    db.prepare("PRAGMA journal_mode = WAL").get();
  }
  return db;
}

function ensureTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboard_jobs (
      id INTEGER PRIMARY KEY,
      job_key TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      company TEXT NOT NULL,
      title TEXT NOT NULL,
      location TEXT NOT NULL,
      posting_url TEXT NOT NULL,
      title_family TEXT NOT NULL,
      posted_at TEXT NOT NULL,
      added_at TEXT NOT NULL,
      applied_at TEXT,
      dismissed_at TEXT,
      evidence TEXT NOT NULL,
      gap TEXT NOT NULL,
      reported_pay TEXT
    )
  `);
  const columns = db.prepare("PRAGMA table_info(dashboard_jobs)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "dismissed_at")) {
    db.exec("ALTER TABLE dashboard_jobs ADD COLUMN dismissed_at TEXT");
  }
  if (!columns.some((column) => column.name === "reported_pay")) {
    db.exec("ALTER TABLE dashboard_jobs ADD COLUMN reported_pay TEXT");
  }
}
