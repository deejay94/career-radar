import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataFile } from "./dataPath.js";

export const defaultRadarDatabasePath = dataFile("radar.sqlite");

export class RadarDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RadarDatabaseError";
  }
}

export function resolveRadarDatabasePath(databasePath = defaultRadarDatabasePath): string {
  if (databasePath === ":memory:" || isAbsolute(databasePath)) {
    return databasePath;
  }
  return join(dirname(defaultRadarDatabasePath), databasePath);
}

export function openRadarDatabase(databasePath = defaultRadarDatabasePath): DatabaseSync {
  const path = resolveRadarDatabasePath(databasePath);
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch {
    throw new RadarDatabaseError("Radar database could not be opened.");
  }

  try {
    db.prepare("PRAGMA busy_timeout = 5000").get();
    db.prepare("PRAGMA foreign_keys = ON").get();
    if (path !== ":memory:") {
      db.prepare("PRAGMA journal_mode = WAL").get();
    }
    migrateRadarDatabase(db);
  } catch (error) {
    db.close();
    if (error instanceof RadarDatabaseError) {
      throw error;
    }
    throw new RadarDatabaseError("Radar database could not be opened.");
  }

  return db;
}

export function migrateRadarDatabase(db: DatabaseSync): void {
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

  if (!applied.has("001_companies_and_evidence")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS companies (
          id INTEGER PRIMARY KEY,
          canonical_domain TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          website TEXT,
          description TEXT,
          industry TEXT,
          stage TEXT,
          employee_range TEXT,
          funding_amount TEXT,
          funding_date TEXT,
          careers_url TEXT,
          fit_category TEXT,
          fit_rationale TEXT,
          unknowns TEXT,
          review_status TEXT NOT NULL DEFAULT 'new',
          lead_type TEXT NOT NULL DEFAULT 'networking',
          source TEXT,
          fixture INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS evidence (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          source_url TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          claim TEXT NOT NULL,
          source_type TEXT NOT NULL,
          fixture INTEGER NOT NULL DEFAULT 0,
          UNIQUE(company_id, source_url, claim)
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "001_companies_and_evidence",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("002_jobs_and_identity")) {
    db.exec("BEGIN");
    try {
      const columns = db.prepare("PRAGMA table_info(companies)").all() as { name: string }[];
      if (!columns.some((column) => column.name === "identity_key")) {
        db.exec("ALTER TABLE companies ADD COLUMN identity_key TEXT");
      }
      if (!columns.some((column) => column.name === "identity_status")) {
        db.exec("ALTER TABLE companies ADD COLUMN identity_status TEXT NOT NULL DEFAULT 'resolved'");
      }
      db.exec(`
        UPDATE companies
        SET identity_key = canonical_domain
        WHERE identity_key IS NULL OR identity_key = '';
        CREATE UNIQUE INDEX IF NOT EXISTS companies_identity_key ON companies(identity_key);

        CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY,
          company_id INTEGER REFERENCES companies(id),
          provider TEXT NOT NULL,
          external_id TEXT NOT NULL,
          canonical_url TEXT,
          title TEXT,
          description TEXT,
          location TEXT,
          workplace_type TEXT,
          compensation TEXT,
          posted_at TEXT,
          observed_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          fixture INTEGER NOT NULL DEFAULT 0,
          UNIQUE(provider, external_id)
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "002_jobs_and_identity",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("003_contacts_drafts_activity")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS contacts (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          name TEXT NOT NULL,
          role TEXT,
          profile_url TEXT,
          business_email TEXT,
          verification_status TEXT NOT NULL,
          source_url TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          fixture INTEGER NOT NULL DEFAULT 0,
          UNIQUE(company_id, profile_url)
        );

        CREATE TABLE IF NOT EXISTS outreach_drafts (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          job_id INTEGER REFERENCES jobs(id),
          contact_id INTEGER REFERENCES contacts(id),
          channel TEXT NOT NULL,
          subject TEXT,
          body TEXT NOT NULL,
          evidence_refs TEXT NOT NULL,
          review_status TEXT NOT NULL DEFAULT 'pending_review',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS activities (
          id INTEGER PRIMARY KEY,
          company_id INTEGER,
          job_id INTEGER,
          contact_id INTEGER,
          draft_id INTEGER,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          notes TEXT,
          follow_up_on TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS handoffs (
          id INTEGER PRIMARY KEY,
          run_key TEXT NOT NULL UNIQUE,
          stage TEXT NOT NULL,
          entity_id INTEGER NOT NULL,
          status TEXT NOT NULL,
          next_action TEXT,
          created_at TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "003_contacts_drafts_activity",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("004_aliases_and_source_checks")) {
    db.exec("BEGIN");
    try {
      const columns = db.prepare("PRAGMA table_info(companies)").all() as { name: string }[];
      if (!columns.some((column) => column.name === "last_checked_at")) {
        db.exec("ALTER TABLE companies ADD COLUMN last_checked_at TEXT");
      }
      db.exec(`
        UPDATE companies
        SET last_checked_at = updated_at
        WHERE last_checked_at IS NULL OR last_checked_at = '';

        CREATE TABLE IF NOT EXISTS company_aliases (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          provider TEXT NOT NULL,
          external_id TEXT NOT NULL,
          UNIQUE(provider, external_id)
        );

        CREATE TABLE IF NOT EXISTS source_checks (
          id INTEGER PRIMARY KEY,
          source TEXT NOT NULL,
          status TEXT NOT NULL,
          failure_reason TEXT,
          checked_at TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "004_aliases_and_source_checks",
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
    throw new RadarDatabaseError(message);
  }
  return id;
}
