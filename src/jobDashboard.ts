import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { matchTitleFamily } from "./titleFamilies.js";

export const POSTING_WINDOW_HOURS = 48;
const POSTING_WINDOW_MS = POSTING_WINDOW_HOURS * 60 * 60 * 1000;

export type IncomingJob = {
  id: string;
  title: string;
  company: string;
  url: string;
  location: string;
  postedAt: string;
  excerpt: string;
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
};

export type JobStatusFilter = "all" | "waiting" | "applied";

const defaultDatabasePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
  "jobs.sqlite",
);

function matchesPreferredLocation(location: string, preferredLocation: string): boolean {
  const value = location.toLowerCase();
  const preferred = preferredLocation.toLowerCase();
  if (value.includes("remote") || value.includes(preferred)) {
    return true;
  }
  return preferred === "united states" && /\b(usa|u\.s\.a?|us)\b/.test(value);
}

export function assessJob(
  job: IncomingJob,
  technologies: readonly string[],
  preferredLocation: string,
): { evidence: string; gap: string } {
  const haystack = `${job.title} ${job.excerpt}`.toLowerCase();
  const found = technologies.filter((technology) => haystack.includes(technology.toLowerCase()));
  const evidence =
    found.length > 0
      ? `Mentions ${found.join(", ")} from the sample profile.`
      : "No TypeScript, React, or Python mention in the title or excerpt.";
  const location = job.location.trim();
  const locationGap =
    location.length === 0
      ? "Location was not listed."
      : matchesPreferredLocation(location, preferredLocation)
        ? ""
        : `Location is ${location}; preference is ${preferredLocation}.`;
  const gap = ["Reported pay was not on the listing.", locationGap].filter(Boolean).join(" ");
  return { evidence, gap };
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
  ): { added: number; alreadyTracked: number } {
    const db = this.db;
    try {
      const insert = db.prepare(`
        INSERT INTO dashboard_jobs (
          job_key, source, company, title, location, posting_url, title_family,
          posted_at, added_at, applied_at, evidence, gap
        ) VALUES (?, 'jobicy', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT(job_key) DO UPDATE SET
          company = excluded.company,
          title = excluded.title,
          location = excluded.location,
          posting_url = excluded.posting_url,
          title_family = excluded.title_family,
          posted_at = excluded.posted_at,
          evidence = excluded.evidence,
          gap = excluded.gap
      `);
      let added = 0;
      let alreadyTracked = 0;
      const addedAt = now.toISOString();
      for (const job of jobsPostedSince(jobs, now)) {
        const titleFamily = matchTitleFamily(job.title);
        if (!titleFamily) {
          continue;
        }
        const notes = assessJob(job, technologies, preferredLocation);
        const jobKey = `jobicy:${job.id}`;
        const existed = db.prepare("SELECT id FROM dashboard_jobs WHERE job_key = ?").get(jobKey);
        const result = insert.run(
          jobKey,
          job.company,
          job.title,
          job.location,
          job.url,
          titleFamily,
          job.postedAt,
          addedAt,
          notes.evidence,
          notes.gap,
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

  list(addedOn?: string, status: JobStatusFilter = "all"): StoredJob[] {
    const db = this.db;
    try {
      const rows = db
        .prepare(
          `
          SELECT id, job_key, source, company, title, location, posting_url, title_family,
                 posted_at, added_at, applied_at, evidence, gap
          FROM dashboard_jobs
          WHERE (? IS NULL OR substr(added_at, 1, 10) = ?)
            AND (
              ? = 'all'
              OR (? = 'waiting' AND applied_at IS NULL)
              OR (? = 'applied' AND applied_at IS NOT NULL)
            )
          ORDER BY title_family, added_at DESC, id DESC
        `,
        )
        .all(addedOn ?? null, addedOn ?? null, status, status, status) as DashboardRow[];
      return rows.map(toStoredJob);
    } finally {
      /* Connection stays open. */
    }
  }

  addedDates(): string[] {
    const db = this.db;
    try {
      const rows = db
        .prepare(
          `SELECT DISTINCT substr(added_at, 1, 10) AS added_on
           FROM dashboard_jobs
           ORDER BY added_on DESC`,
        )
        .all() as { added_on: string }[];
      return rows.map((row) => row.added_on);
    } finally {
      /* Connection stays open. */
    }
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
                  posted_at, added_at, applied_at, evidence, gap
           FROM dashboard_jobs WHERE id = ?`,
        )
        .get(id) as DashboardRow | undefined;
      return row ? toStoredJob(row) : null;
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
      evidence TEXT NOT NULL,
      gap TEXT NOT NULL
    )
  `);
}
