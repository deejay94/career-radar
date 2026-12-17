import { mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import * as z from "zod";

const BOARD_FILENAME = "board.example.json";

const boardConfigPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  BOARD_FILENAME,
);

const nonEmptyString = z.string().min(1);

const payComponentSchema = z.strictObject({
  compensationType: nonEmptyString.optional(),
  interval: nonEmptyString.optional(),
  currencyCode: nonEmptyString.optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});

const reportedPaySchema = z.strictObject({
  summary: nonEmptyString.optional(),
  components: z.array(payComponentSchema),
});

const listingSchema = z.strictObject({
  source: nonEmptyString,
  key: nonEmptyString,
  company: nonEmptyString,
  title: nonEmptyString.optional(),
  location: nonEmptyString.optional(),
  workplaceType: nonEmptyString.optional(),
  description: nonEmptyString.optional(),
  postingUrl: nonEmptyString.optional(),
  reportedPay: reportedPaySchema.optional(),
});

export const saveJobInputSchema = z.strictObject({
  listing: listingSchema,
  fit: nonEmptyString,
  gaps: nonEmptyString,
});

const boardConfigSchema = z.strictObject({
  boardName: nonEmptyString,
  company: nonEmptyString,
  databasePath: nonEmptyString,
});

type SaveJobInputParsed = z.infer<typeof saveJobInputSchema>;

export type SaveJobInput = SaveJobInputParsed;

export type SaveJobResult = {
  id: number;
  status: "saved" | "already_saved";
};

export class SaveJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SaveJobError";
  }
}

function formatPath(path: PropertyKey[]): string {
  if (path.length === 0) {
    return "value";
  }

  return path.map((segment) => String(segment)).join(".");
}

function describeIssue(issue: z.ZodIssue, label: string): string {
  const path = formatPath(issue.path);

  switch (issue.code) {
    case "invalid_type":
      return `${label} is invalid at ${path}: expected ${issue.expected}.`;
    case "unrecognized_keys":
      return `${label} is invalid at ${path}: unexpected field ${issue.keys.join(", ")}.`;
    case "invalid_value":
      return `${label} is invalid at ${path}: expected ${issue.values.join(" or ")}.`;
    case "too_small":
      if (issue.origin === "array") {
        return `${label} is invalid at ${path}: expected at least one entry.`;
      }
      if (issue.origin === "number" || issue.origin === "int") {
        return `${label} is invalid at ${path}: expected a number.`;
      }
      return `${label} is invalid at ${path}: expected a non-empty value.`;
    default:
      return `${label} is invalid at ${path}.`;
  }
}

function invalidMessage(issues: z.ZodIssue[], label: string, fallback: string): string {
  if (issues.length === 0) {
    return fallback;
  }

  return issues.map((issue) => describeIssue(issue, label)).join("\n");
}

function readDatabasePath(): string {
  let text: string;
  try {
    text = readFileSync(boardConfigPath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code === "ENOENT") {
      throw new SaveJobError(`Job board configuration is missing (${BOARD_FILENAME}).`);
    }
    throw new SaveJobError(`Job board configuration could not be read (${BOARD_FILENAME}).`);
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new SaveJobError(`Job board configuration is not valid JSON (${BOARD_FILENAME}).`);
  }

  const parsed = boardConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new SaveJobError(
      invalidMessage(
        parsed.error.issues,
        "Job board configuration",
        `Job board configuration has an invalid shape (${BOARD_FILENAME}).`,
      ),
    );
  }
  return parsed.data.databasePath;
}

function resolveDatabasePath(databasePath: string): string {
  if (databasePath === ":memory:" || isAbsolute(databasePath)) {
    return databasePath;
  }

  return join(dirname(boardConfigPath), databasePath);
}

function openDatabase(databasePath: string): DatabaseSync {
  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(databasePath);
  } catch {
    throw new SaveJobError("Recommendation database could not be opened.");
  }

  try {
    db.prepare("PRAGMA busy_timeout = 5000").get();
    if (databasePath !== ":memory:") {
      db.prepare("PRAGMA journal_mode = WAL").get();
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommendations (
        id INTEGER PRIMARY KEY,
        job_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        company TEXT NOT NULL,
        title TEXT,
        location TEXT,
        workplace_type TEXT,
        description TEXT,
        posting_url TEXT,
        reported_pay TEXT,
        fit TEXT NOT NULL,
        gaps TEXT NOT NULL
      )
    `);
  } catch {
    db.close();
    throw new SaveJobError("Recommendation database could not be opened.");
  }
  return db;
}

function rowId(value: number | bigint): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new SaveJobError("Recommendation could not be saved.");
  }
  return id;
}

function insertRecommendation(db: DatabaseSync, input: SaveJobInputParsed): SaveJobResult {
  const listing = input.listing;
  // A second insert of the same job_key does nothing, so the first fit and gaps stay.
  const inserted = db
    .prepare(
      `
      INSERT INTO recommendations (
        job_key, source, company, title, location, workplace_type,
        description, posting_url, reported_pay, fit, gaps
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_key) DO NOTHING
    `,
    )
    .run(
      listing.key,
      listing.source,
      listing.company,
      listing.title ?? null,
      listing.location ?? null,
      listing.workplaceType ?? null,
      listing.description ?? null,
      listing.postingUrl ?? null,
      listing.reportedPay === undefined ? null : JSON.stringify(listing.reportedPay),
      input.fit,
      input.gaps,
    );

  if (Number(inserted.changes) === 1) {
    return { id: rowId(inserted.lastInsertRowid), status: "saved" };
  }

  const existing = db.prepare("SELECT id FROM recommendations WHERE job_key = ?").get(listing.key) as
    | { id: number | bigint }
    | undefined;
  if (!existing) {
    throw new SaveJobError("Recommendation could not be saved.");
  }
  return { id: rowId(existing.id), status: "already_saved" };
}

export function saveJob(input: SaveJobInput, databasePath?: string): SaveJobResult {
  const parsed = saveJobInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new SaveJobError(
      invalidMessage(parsed.error.issues, "Recommendation", "Recommendation is invalid."),
    );
  }

  const db = openDatabase(resolveDatabasePath(databasePath ?? readDatabasePath()));
  try {
    return insertRecommendation(db, parsed.data);
  } finally {
    db.close();
  }
}
