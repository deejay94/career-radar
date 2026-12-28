import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dataFile } from "./dataPath.js";
import { defaultRadarDatabasePath, openRadarDatabase, rowId } from "./radarDb.js";

const recommendationsPath = dataFile("recommendations.sqlite");

export type StoredJob = {
  id: number;
  companyId: number | null;
  provider: string;
  externalId: string;
  canonicalUrl: string | null;
  title: string | null;
  description: string | null;
  location: string | null;
  workplaceType: string | null;
  compensation: string | null;
  postedAt: string | null;
  observedAt: string;
  status: string;
  fixture: boolean;
};

export type SaveStoredJobInput = {
  companyId?: number | null;
  provider: string;
  externalId: string;
  canonicalUrl?: string | null;
  title?: string | null;
  description?: string | null;
  location?: string | null;
  workplaceType?: string | null;
  compensation?: string | null;
  postedAt?: string | null;
  fixture?: boolean;
};

export function saveStoredJob(
  input: SaveStoredJobInput,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
): { id: number; status: "saved" | "already_saved" } {
  const db = openRadarDatabase(databasePath);
  try {
    const inserted = db
      .prepare(
        `INSERT INTO jobs (
           company_id, provider, external_id, canonical_url, title, description, location,
           workplace_type, compensation, posted_at, observed_at, status, fixture
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
         ON CONFLICT(provider, external_id) DO NOTHING`,
      )
      .run(
        input.companyId ?? null,
        input.provider,
        input.externalId,
        input.canonicalUrl ?? null,
        input.title ?? null,
        input.description ?? null,
        input.location ?? null,
        input.workplaceType ?? null,
        input.compensation ?? null,
        input.postedAt ?? null,
        now.toISOString(),
        input.fixture ? 1 : 0,
      );

    if (Number(inserted.changes) === 1) {
      return { id: rowId(inserted.lastInsertRowid, "Job could not be saved."), status: "saved" };
    }

    const existing = db
      .prepare("SELECT id FROM jobs WHERE provider = ? AND external_id = ?")
      .get(input.provider, input.externalId) as { id: number } | undefined;
    if (!existing) {
      throw new Error("Job could not be saved.");
    }
    if (input.companyId) {
      db.prepare("UPDATE jobs SET company_id = COALESCE(company_id, ?) WHERE id = ?").run(
        input.companyId,
        existing.id,
      );
    }
    return { id: existing.id, status: "already_saved" };
  } finally {
    db.close();
  }
}

export function listJobsForCompany(
  companyId: number,
  databasePath = defaultRadarDatabasePath,
): StoredJob[] {
  const db = openRadarDatabase(databasePath);
  try {
    const rows = db
      .prepare(
        `SELECT id, company_id, provider, external_id, canonical_url, title, description, location,
                workplace_type, compensation, posted_at, observed_at, status, fixture
         FROM jobs WHERE company_id = ? ORDER BY id`,
      )
      .all(companyId) as Array<{
      id: number;
      company_id: number | null;
      provider: string;
      external_id: string;
      canonical_url: string | null;
      title: string | null;
      description: string | null;
      location: string | null;
      workplace_type: string | null;
      compensation: string | null;
      posted_at: string | null;
      observed_at: string;
      status: string;
      fixture: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      companyId: row.company_id,
      provider: row.provider,
      externalId: row.external_id,
      canonicalUrl: row.canonical_url,
      title: row.title,
      description: row.description,
      location: row.location,
      workplaceType: row.workplace_type,
      compensation: row.compensation,
      postedAt: row.posted_at,
      observedAt: row.observed_at,
      status: row.status,
      fixture: row.fixture === 1,
    }));
  } finally {
    db.close();
  }
}

function slugName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "") || "unknown";
}

export function ensureCompanyForName(
  name: string,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
): number {
  const identityKey = `name:${slugName(name)}`;
  const db = openRadarDatabase(databasePath);
  try {
    const existing = db
      .prepare("SELECT id FROM companies WHERE identity_key = ? OR lower(name) = ?")
      .get(identityKey, name.trim().toLowerCase()) as { id: number } | undefined;
    if (existing) {
      return existing.id;
    }
    const timestamp = now.toISOString();
    const inserted = db
      .prepare(
        `INSERT INTO companies (
           canonical_domain, identity_key, identity_status, name, website, review_status, lead_type,
           source, fixture, created_at, updated_at
         ) VALUES (?, ?, 'unresolved', ?, NULL, 'new', 'job', 'legacy_recommendation', 0, ?, ?)`,
      )
      .run(`${slugName(name)}.unresolved.invalid`, identityKey, name.trim(), timestamp, timestamp);
    return rowId(inserted.lastInsertRowid, "Company could not be saved.");
  } finally {
    db.close();
  }
}

export function linkRecommendationsToCompanies(
  radarPath = defaultRadarDatabasePath,
  recommendationPath = recommendationsPath,
): { linked: number; createdCompanies: number } {
  if (recommendationPath !== ":memory:" && !existsSync(recommendationPath)) {
    return { linked: 0, createdCompanies: 0 };
  }

  const recDb = new DatabaseSync(recommendationPath);
  try {
    recDb.prepare("PRAGMA busy_timeout = 5000").get();
    const table = recDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'recommendations'")
      .get() as { name: string } | undefined;
    if (!table) {
      return { linked: 0, createdCompanies: 0 };
    }
    const columns = recDb.prepare("PRAGMA table_info(recommendations)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "company_id")) {
      recDb.exec("ALTER TABLE recommendations ADD COLUMN company_id INTEGER");
    }

    const rows = recDb
      .prepare("SELECT id, job_key, source, company, title, posting_url, location, description, reported_pay FROM recommendations")
      .all() as Array<{
      id: number;
      job_key: string;
      source: string;
      company: string;
      title: string | null;
      posting_url: string | null;
      location: string | null;
      description: string | null;
      reported_pay: string | null;
    }>;

    let linked = 0;
    let createdCompanies = 0;
    for (const row of rows) {
      const before = openRadarDatabase(radarPath);
      let existed = false;
      try {
        existed = Boolean(
          before
            .prepare("SELECT id FROM companies WHERE lower(name) = ?")
            .get(row.company.trim().toLowerCase()),
        );
      } finally {
        before.close();
      }
      const companyId = ensureCompanyForName(row.company, radarPath);
      if (!existed) {
        createdCompanies += 1;
      }
      recDb.prepare("UPDATE recommendations SET company_id = ? WHERE id = ? AND company_id IS NULL").run(
        companyId,
        row.id,
      );
      const [provider, ...rest] = row.job_key.split(":");
      saveStoredJob(
        {
          companyId,
          provider: provider || row.source,
          externalId: rest.join(":") || row.job_key,
          canonicalUrl: row.posting_url,
          title: row.title,
          description: row.description,
          location: row.location,
          compensation: row.reported_pay,
        },
        radarPath,
      );
      linked += 1;
    }
    return { linked, createdCompanies };
  } finally {
    recDb.close();
  }
}
