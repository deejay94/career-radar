import type { DatabaseSync } from "node:sqlite";

export const APPLICATION_STATUSES = ["new", "saved", "applied", "dismissed"] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export type ApplicationState = {
  jobId: number;
  status: ApplicationStatus;
  notes: string | null;
  updatedAt: string;
};

export function isApplicationStatus(value: string): value is ApplicationStatus {
  return (APPLICATION_STATUSES as readonly string[]).includes(value);
}

export function getApplicationState(db: DatabaseSync, jobId: number): ApplicationState {
  const row = db
    .prepare("SELECT job_id, status, notes, updated_at FROM application_state WHERE job_id = ?")
    .get(jobId) as { job_id: number; status: string; notes: string | null; updated_at: string } | undefined;
  if (!row || !isApplicationStatus(row.status)) {
    return { jobId, status: "new", notes: null, updatedAt: "" };
  }
  return {
    jobId: row.job_id,
    status: row.status,
    notes: row.notes,
    updatedAt: row.updated_at,
  };
}

export function listApplicationStates(db: DatabaseSync): Map<number, ApplicationState> {
  const rows = db.prepare("SELECT job_id, status, notes, updated_at FROM application_state").all() as Array<{
    job_id: number;
    status: string;
    notes: string | null;
    updated_at: string;
  }>;
  const states = new Map<number, ApplicationState>();
  for (const row of rows) {
    if (!isApplicationStatus(row.status)) {
      continue;
    }
    states.set(row.job_id, {
      jobId: row.job_id,
      status: row.status,
      notes: row.notes,
      updatedAt: row.updated_at,
    });
  }
  return states;
}

export function setApplicationStatus(
  db: DatabaseSync,
  jobId: number,
  status: ApplicationStatus,
  notes: string | null = null,
  now = new Date(),
): ApplicationState {
  const job = db.prepare("SELECT id FROM jobs WHERE id = ?").get(jobId) as { id: number } | undefined;
  if (!job) {
    throw new Error("Job was not found.");
  }
  db.prepare(
    `INSERT INTO application_state (job_id, status, notes, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(job_id) DO UPDATE SET
       status = excluded.status,
       notes = COALESCE(excluded.notes, application_state.notes),
       updated_at = excluded.updated_at`,
  ).run(jobId, status, notes, now.toISOString());
  return getApplicationState(db, jobId);
}
