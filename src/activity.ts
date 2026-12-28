import * as z from "zod";
import { defaultRadarDatabasePath, openRadarDatabase, rowId } from "./radarDb.js";

const nonEmptyString = z.string().min(1);

export const recordActivityInputSchema = z.strictObject({
  companyId: z.number().int().positive().optional(),
  jobId: z.number().int().positive().optional(),
  contactId: z.number().int().positive().optional(),
  draftId: z.number().int().positive().optional(),
  kind: z.enum(["review", "application", "outreach"]),
  status: nonEmptyString,
  notes: nonEmptyString.optional(),
  followUpOn: nonEmptyString.optional(),
});

export class ActivityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActivityError";
  }
}

export function recordActivity(
  input: z.infer<typeof recordActivityInputSchema>,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
) {
  const parsed = recordActivityInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ActivityError("Activity is invalid.");
  }
  const db = openRadarDatabase(databasePath);
  try {
    if (parsed.data.followUpOn) {
      const duplicate = db
        .prepare(
          `SELECT id FROM activities
           WHERE kind = ? AND status = ? AND ifnull(company_id, 0) = ? AND ifnull(follow_up_on, '') = ?`,
        )
        .get(
          parsed.data.kind,
          parsed.data.status,
          parsed.data.companyId ?? 0,
          parsed.data.followUpOn,
        ) as { id: number } | undefined;
      if (duplicate) {
        return { id: duplicate.id, status: "already_saved" as const };
      }
    }
    const inserted = db
      .prepare(
        `INSERT INTO activities (
           company_id, job_id, contact_id, draft_id, kind, status, notes, follow_up_on, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.data.companyId ?? null,
        parsed.data.jobId ?? null,
        parsed.data.contactId ?? null,
        parsed.data.draftId ?? null,
        parsed.data.kind,
        parsed.data.status,
        parsed.data.notes ?? null,
        parsed.data.followUpOn ?? null,
        now.toISOString(),
      );
    return { id: rowId(inserted.lastInsertRowid, "Activity could not be saved."), status: "saved" as const };
  } finally {
    db.close();
  }
}

export function listActivities(databasePath = defaultRadarDatabasePath) {
  const db = openRadarDatabase(databasePath);
  try {
    return db.prepare("SELECT * FROM activities ORDER BY id DESC").all();
  } finally {
    db.close();
  }
}

export function recordHandoff(
  runKey: string,
  stage: string,
  entityId: number,
  nextAction: string,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
) {
  const db = openRadarDatabase(databasePath);
  try {
    const inserted = db
      .prepare(
        `INSERT INTO handoffs (run_key, stage, entity_id, status, next_action, created_at)
         VALUES (?, ?, ?, 'complete', ?, ?)
         ON CONFLICT(run_key) DO NOTHING`,
      )
      .run(runKey, stage, entityId, nextAction, now.toISOString());
    if (Number(inserted.changes) === 1) {
      return { status: "saved" as const };
    }
    return { status: "already_saved" as const };
  } finally {
    db.close();
  }
}
