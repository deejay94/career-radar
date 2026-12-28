import { defaultRadarDatabasePath, openRadarDatabase } from "./radarDb.js";

export type ReviewLead = {
  id: number;
  name: string;
  canonical_domain: string;
  industry: string | null;
  stage: string | null;
  fit_category: string | null;
  fit_rationale: string | null;
  unknowns: string | null;
  review_status: string;
  lead_type: string;
  careers_url: string | null;
  fixture: number;
  source: string | null;
  last_checked_at: string | null;
  updated_at: string;
  leadKind: "job" | "networking";
  jobs: Array<Record<string, unknown>>;
  contacts: Array<Record<string, unknown>>;
  drafts: Array<Record<string, unknown>>;
  activities: Array<Record<string, unknown>>;
};

export function listReviewQueue(databasePath = defaultRadarDatabasePath, limit = 20): ReviewLead[] {
  const db = openRadarDatabase(databasePath);
  try {
    const companies = db
      .prepare(
        `SELECT id, name, canonical_domain, industry, stage, fit_category, fit_rationale, unknowns,
                review_status, lead_type, careers_url, fixture, source, last_checked_at, updated_at
         FROM companies
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Omit<ReviewLead, "leadKind" | "jobs" | "contacts" | "drafts" | "activities">>;

    return companies.map((company) => {
      const jobs = db
        .prepare("SELECT id, title, canonical_url, compensation, provider FROM jobs WHERE company_id = ? ORDER BY id")
        .all(company.id) as Array<Record<string, unknown>>;
      const contacts = db
        .prepare(
          "SELECT id, name, role, profile_url, business_email, verification_status FROM contacts WHERE company_id = ?",
        )
        .all(company.id) as Array<Record<string, unknown>>;
      const drafts = db
        .prepare(
          "SELECT id, channel, subject, body, review_status, created_at FROM outreach_drafts WHERE company_id = ? ORDER BY id DESC",
        )
        .all(company.id) as Array<Record<string, unknown>>;
      const activities = db
        .prepare("SELECT kind, status, notes, follow_up_on, created_at FROM activities WHERE company_id = ? ORDER BY id DESC")
        .all(company.id) as Array<Record<string, unknown>>;
      return {
        ...company,
        leadKind: jobs.length > 0 ? "job" : "networking",
        jobs,
        contacts,
        drafts,
        activities,
      };
    });
  } finally {
    db.close();
  }
}
