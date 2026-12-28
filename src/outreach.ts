import * as z from "zod";
import { getCandidateProfile } from "./getCandidateProfile.js";
import { getCompany } from "./companies.js";
import { defaultRadarDatabasePath, openRadarDatabase, rowId } from "./radarDb.js";

const nonEmptyString = z.string().min(1);

export const outreachContextInputSchema = z.strictObject({
  companyId: z.number().int().positive(),
  jobId: z.number().int().positive().optional(),
  contactId: z.number().int().positive().optional(),
});

export const saveOutreachDraftInputSchema = z.strictObject({
  companyId: z.number().int().positive(),
  jobId: z.number().int().positive().optional(),
  contactId: z.number().int().positive().optional(),
  channel: z.enum(["email", "linkedin"]),
  subject: nonEmptyString.nullable().optional(),
  body: nonEmptyString,
  evidenceRefs: z.array(nonEmptyString).min(1),
});

export class OutreachError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutreachError";
  }
}

const forbiddenClaims = [
  /i (have )?applied/i,
  /application (was |has been )?submitted/i,
  /we spoke/i,
  /as discussed/i,
];

export function getOutreachContext(
  input: z.infer<typeof outreachContextInputSchema>,
  databasePath = defaultRadarDatabasePath,
) {
  const parsed = outreachContextInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new OutreachError("Outreach context request is invalid.");
  }

  const company = getCompany(parsed.data.companyId, databasePath);
  const profile = getCandidateProfile();
  const db = openRadarDatabase(databasePath);
  try {
    const job = parsed.data.jobId
      ? db.prepare("SELECT * FROM jobs WHERE id = ? AND company_id = ?").get(parsed.data.jobId, parsed.data.companyId)
      : null;
    const contact = parsed.data.contactId
      ? db
          .prepare("SELECT * FROM contacts WHERE id = ? AND company_id = ?")
          .get(parsed.data.contactId, parsed.data.companyId)
      : db.prepare("SELECT * FROM contacts WHERE company_id = ? ORDER BY id LIMIT 1").get(parsed.data.companyId);

    return {
      company,
      job: job ?? null,
      contact: contact ?? null,
      candidate: {
        targetRoles: profile.targetRoles,
        evidence: profile.evidence,
      },
      speculative: !job,
    };
  } finally {
    db.close();
  }
}

export function saveOutreachDraft(
  input: z.infer<typeof saveOutreachDraftInputSchema>,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
): { id: number; status: "saved" | "already_saved"; reviewStatus: "pending_review" } {
  const parsed = saveOutreachDraftInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new OutreachError("Outreach draft is invalid.");
  }
  if (forbiddenClaims.some((pattern) => pattern.test(parsed.data.body))) {
    throw new OutreachError("Draft claims an application, familiarity, or send that is not recorded.");
  }

  const db = openRadarDatabase(databasePath);
  try {
    const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(parsed.data.companyId);
    if (!company) {
      throw new OutreachError("Company was not found.");
    }

    const existing = db
      .prepare(
        `SELECT id FROM outreach_drafts
         WHERE company_id = ? AND ifnull(job_id, 0) = ? AND ifnull(contact_id, 0) = ? AND channel = ?`,
      )
      .get(
        parsed.data.companyId,
        parsed.data.jobId ?? 0,
        parsed.data.contactId ?? 0,
        parsed.data.channel,
      ) as { id: number } | undefined;
    if (existing) {
      return { id: existing.id, status: "already_saved", reviewStatus: "pending_review" };
    }

    const inserted = db
      .prepare(
        `INSERT INTO outreach_drafts (
           company_id, job_id, contact_id, channel, subject, body, evidence_refs, review_status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_review', ?)`,
      )
      .run(
        parsed.data.companyId,
        parsed.data.jobId ?? null,
        parsed.data.contactId ?? null,
        parsed.data.channel,
        parsed.data.subject ?? null,
        parsed.data.body,
        JSON.stringify(parsed.data.evidenceRefs),
        now.toISOString(),
      );
    return {
      id: rowId(inserted.lastInsertRowid, "Outreach draft could not be saved."),
      status: "saved",
      reviewStatus: "pending_review",
    };
  } finally {
    db.close();
  }
}

export function listOutreachDrafts(databasePath = defaultRadarDatabasePath) {
  const db = openRadarDatabase(databasePath);
  try {
    return db
      .prepare(
        `SELECT id, company_id, job_id, contact_id, channel, subject, body, evidence_refs, review_status, created_at
         FROM outreach_drafts ORDER BY id DESC`,
      )
      .all();
  } finally {
    db.close();
  }
}
