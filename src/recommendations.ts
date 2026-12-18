import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export type Recommendation = {
  id: number;
  jobKey: string;
  source: string;
  company: string;
  title: string;
  location: string;
  postingUrl: string;
  reportedPay: string | null;
  fit: string;
  gaps: string;
};

const defaultDatabasePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
  "recommendations.sqlite",
);

const currentSources = new Set(["jobicy", "remotive"]);

export function listRecommendations(databasePath = defaultDatabasePath): Recommendation[] {
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    return [];
  }
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("PRAGMA busy_timeout = 5000").get();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'recommendations'")
      .get() as { name: string } | undefined;
    if (!table) {
      return [];
    }
    const rows = db
      .prepare(
        `SELECT id, job_key, source, company, title, location, posting_url, reported_pay, fit, gaps
         FROM recommendations
         ORDER BY id DESC`,
      )
      .all() as RecommendationRow[];
    return rows
      .filter((row) => currentSources.has(row.source))
      .map(toRecommendation)
      .filter((row) => row.title.length > 0 && row.postingUrl.length > 0);
  } finally {
    db.close();
  }
}

type RecommendationRow = {
  id: number;
  job_key: string;
  source: string;
  company: string;
  title: string | null;
  location: string | null;
  posting_url: string | null;
  reported_pay: string | null;
  fit: string;
  gaps: string;
};

function toRecommendation(row: RecommendationRow): Recommendation {
  return {
    id: row.id,
    jobKey: row.job_key,
    source: row.source,
    company: row.company,
    title: row.title?.trim() ?? "",
    location: row.location?.trim() ?? "",
    postingUrl: row.posting_url?.trim() ?? "",
    reportedPay: paySummary(row.reported_pay),
    fit: row.fit,
    gaps: row.gaps,
  };
}

function paySummary(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as { summary?: unknown };
    return typeof parsed.summary === "string" && parsed.summary.trim().length > 0
      ? parsed.summary.trim()
      : null;
  } catch {
    return null;
  }
}
