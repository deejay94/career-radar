import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataFile } from "./dataPath.js";

export const defaultDatabasePath = dataFile("career-radar.sqlite");

export class DatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseError";
  }
}

export function resolveDatabasePath(databasePath = defaultDatabasePath): string {
  if (databasePath === ":memory:" || isAbsolute(databasePath)) {
    return databasePath;
  }
  return join(dirname(defaultDatabasePath), databasePath);
}

export function openDatabase(databasePath = defaultDatabasePath): DatabaseSync {
  const path = resolveDatabasePath(databasePath);
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch {
    throw new DatabaseError("Career Radar database could not be opened.");
  }

  try {
    db.prepare("PRAGMA busy_timeout = 5000").get();
    db.prepare("PRAGMA foreign_keys = ON").get();
    if (path !== ":memory:") {
      db.prepare("PRAGMA journal_mode = WAL").get();
    }
    migrateDatabase(db);
  } catch (error) {
    db.close();
    if (error instanceof DatabaseError) {
      throw error;
    }
    throw new DatabaseError("Career Radar database could not be opened.");
  }

  return db;
}

export function migrateDatabase(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const applied = new Set(
    (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: string }>).map(
      (row) => row.id,
    ),
  );

  if (!applied.has("001_companies_and_career_sources")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS companies (
          id INTEGER PRIMARY KEY,
          source TEXT NOT NULL,
          source_id TEXT NOT NULL,
          name TEXT NOT NULL,
          website TEXT,
          canonical_domain TEXT,
          yc_batch TEXT,
          industry TEXT,
          team_size INTEGER,
          location TEXT,
          hiring_hint INTEGER,
          last_seen TEXT NOT NULL,
          UNIQUE(source, source_id)
        );

        CREATE UNIQUE INDEX IF NOT EXISTS companies_canonical_domain
          ON companies(canonical_domain)
          WHERE canonical_domain IS NOT NULL;

        CREATE TABLE IF NOT EXISTS career_sources (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL UNIQUE REFERENCES companies(id),
          careers_url TEXT,
          provider TEXT,
          board_id TEXT,
          discovery_status TEXT NOT NULL,
          last_checked TEXT NOT NULL,
          error TEXT
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "001_companies_and_career_sources",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("002_discovery_method_and_search_cache")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        ALTER TABLE career_sources ADD COLUMN discovery_method TEXT;
        ALTER TABLE career_sources ADD COLUMN last_searched TEXT;

        CREATE TABLE IF NOT EXISTS search_cache (
          query TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          response_json TEXT NOT NULL,
          fetched_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS search_usage (
          id INTEGER PRIMARY KEY,
          provider TEXT NOT NULL,
          query TEXT NOT NULL,
          requested_at TEXT NOT NULL,
          cached INTEGER NOT NULL,
          estimated_cost_usd REAL NOT NULL
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "002_discovery_method_and_search_cache",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("003_jobs_and_runs")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY,
          company_id INTEGER REFERENCES companies(id),
          company_name TEXT NOT NULL,
          provider TEXT,
          board_id TEXT,
          external_id TEXT,
          canonical_url TEXT NOT NULL UNIQUE,
          application_url TEXT NOT NULL,
          source_url TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT,
          location TEXT,
          remote_eligibility TEXT NOT NULL,
          employment_type TEXT NOT NULL,
          salary_min REAL,
          salary_max REAL,
          salary_currency TEXT,
          salary_interval TEXT,
          salary_text TEXT,
          yc_affiliation TEXT NOT NULL,
          yc_name TEXT,
          yc_batch TEXT,
          posting_status TEXT NOT NULL,
          location_eligibility TEXT NOT NULL,
          employment_eligibility TEXT NOT NULL,
          discovery_source TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          first_seen TEXT NOT NULL,
          last_seen TEXT NOT NULL,
          last_checked TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS jobs_provider_board_external
          ON jobs(provider, board_id, external_id)
          WHERE provider IS NOT NULL AND board_id IS NOT NULL AND external_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS runs (
          id INTEGER PRIMARY KEY,
          stage TEXT NOT NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          status TEXT NOT NULL,
          counts_json TEXT,
          errors_json TEXT
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "003_jobs_and_runs",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("004_source_metadata_and_company_stage")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        ALTER TABLE companies ADD COLUMN company_stage TEXT;
        ALTER TABLE jobs ADD COLUMN source_name TEXT;
        ALTER TABLE jobs ADD COLUMN attribution TEXT;
        ALTER TABLE jobs ADD COLUMN company_stage TEXT;
        ALTER TABLE jobs ADD COLUMN company_size TEXT;
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "004_source_metadata_and_company_stage",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("005_hn_contacts_and_verification")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        ALTER TABLE jobs ADD COLUMN hiring_contact TEXT;
        ALTER TABLE jobs ADD COLUMN founder_contact TEXT;
        ALTER TABLE jobs ADD COLUMN application_instructions TEXT;
        ALTER TABLE jobs ADD COLUMN verification_status TEXT;
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "005_hn_contacts_and_verification",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function rowId(value: number | bigint, message: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new DatabaseError(message);
  }
  return id;
}
