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

  if (!applied.has("006_company_intelligence")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        ALTER TABLE companies ADD COLUMN description TEXT;
        ALTER TABLE companies ADD COLUMN company_type TEXT;
        ALTER TABLE companies ADD COLUMN funding_stage TEXT;
        ALTER TABLE companies ADD COLUMN employee_range TEXT;
        ALTER TABLE companies ADD COLUMN founding_year INTEGER;
        ALTER TABLE companies ADD COLUMN yc_affiliation TEXT;
        ALTER TABLE companies ADD COLUMN builds_ai_products INTEGER;
        ALTER TABLE companies ADD COLUMN founder_contact TEXT;
        ALTER TABLE companies ADD COLUMN hiring_contact TEXT;
        ALTER TABLE companies ADD COLUMN qualification TEXT;
        ALTER TABLE companies ADD COLUMN confidence TEXT;
        ALTER TABLE companies ADD COLUMN evidence_json TEXT;
        ALTER TABLE companies ADD COLUMN last_verified TEXT;
        ALTER TABLE companies ADD COLUMN canonical_id INTEGER;

        CREATE TABLE IF NOT EXISTS company_evidence (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          field TEXT NOT NULL,
          value TEXT,
          source_url TEXT,
          excerpt TEXT,
          confidence TEXT NOT NULL,
          verified_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS company_research_cache (
          company_key TEXT PRIMARY KEY,
          company_id INTEGER,
          researched_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "006_company_intelligence",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("007_qualification_confidence_and_evaluations")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        ALTER TABLE companies ADD COLUMN funding_stage_status TEXT;
        ALTER TABLE companies ADD COLUMN historical_funding_stage TEXT;
        ALTER TABLE companies ADD COLUMN identity_confidence TEXT;
        ALTER TABLE companies ADD COLUMN stage_confidence TEXT;
        ALTER TABLE companies ADD COLUMN headcount_confidence TEXT;
        ALTER TABLE companies ADD COLUMN type_confidence TEXT;
        ALTER TABLE companies ADD COLUMN identity_verified INTEGER;

        CREATE TABLE IF NOT EXISTS job_evaluations (
          id INTEGER PRIMARY KEY,
          job_id INTEGER NOT NULL REFERENCES jobs(id),
          profile_version TEXT NOT NULL,
          rubric_version TEXT NOT NULL,
          model TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          candidate_fit INTEGER,
          fde_alignment INTEGER,
          product_alignment INTEGER,
          ai_alignment INTEGER,
          evaluation_json TEXT NOT NULL,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          estimated_cost_usd REAL NOT NULL,
          evaluated_at TEXT NOT NULL,
          UNIQUE(job_id, profile_version, rubric_version, model, content_hash)
        );

        CREATE TABLE IF NOT EXISTS llm_usage (
          id INTEGER PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          purpose TEXT NOT NULL,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          estimated_cost_usd REAL NOT NULL,
          requested_at TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "007_qualification_confidence_and_evaluations",
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  if (!applied.has("008_application_targets_and_outreach")) {
    db.exec("BEGIN");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS application_state (
          job_id INTEGER PRIMARY KEY REFERENCES jobs(id),
          status TEXT NOT NULL,
          notes TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS target_startups (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          rank INTEGER,
          pinned INTEGER NOT NULL DEFAULT 0,
          selection_source TEXT NOT NULL,
          queue_status TEXT NOT NULL,
          recommendation_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(company_id)
        );

        CREATE TABLE IF NOT EXISTS company_outreach (
          company_id INTEGER PRIMARY KEY REFERENCES companies(id),
          status TEXT NOT NULL,
          moved_from_targets_at TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS outreach_contacts (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          name TEXT,
          title TEXT,
          contact_info TEXT,
          profile_url TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS outreach_interactions (
          id INTEGER PRIMARY KEY,
          company_id INTEGER NOT NULL REFERENCES companies(id),
          contact_id INTEGER REFERENCES outreach_contacts(id),
          job_id INTEGER REFERENCES jobs(id),
          channel TEXT NOT NULL,
          contacted_at TEXT,
          message_or_notes TEXT,
          response_status TEXT,
          next_follow_up_on TEXT,
          created_at TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        "008_application_targets_and_outreach",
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
