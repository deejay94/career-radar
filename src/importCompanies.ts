import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import { canonicalDomain } from "./canonicalDomain.js";
import { rowId } from "./db.js";

const nonEmptyString = z.string().trim().min(1);

export const companyInputSchema = z.strictObject({
  sourceId: nonEmptyString,
  name: nonEmptyString,
  website: z.string().trim().min(1).nullable().optional(),
  ycBatch: z.string().trim().min(1).nullable().optional(),
  industry: z.string().trim().min(1).nullable().optional(),
  teamSize: z.number().int().nonnegative().nullable().optional(),
  location: z.string().trim().min(1).nullable().optional(),
  hiringHint: z.boolean().nullable().optional(),
});

export const companyListSchema = z.array(companyInputSchema).min(1);

export type CompanyInput = z.infer<typeof companyInputSchema>;

export type StoredCompany = {
  id: number;
  source: string;
  sourceId: string;
  name: string;
  website: string | null;
  canonicalDomain: string | null;
  ycBatch: string | null;
  industry: string | null;
  teamSize: number | null;
  location: string | null;
  hiringHint: boolean | null;
  lastSeen: string;
};

export type ImportResult = {
  imported: number;
  updated: number;
  duplicates: number;
  total: number;
};

export class CompanyImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompanyImportError";
  }
}

export function readCompanyList(filePath: string): CompanyInput[] {
  const filename = basename(filePath);
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    throw new CompanyImportError(`Company list could not be read (${filename}).`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new CompanyImportError(`Company list is not valid JSON (${filename}).`);
  }

  const result = companyListSchema.safeParse(parsed);
  if (!result.success) {
    throw new CompanyImportError(`Company list is invalid (${filename}).`);
  }
  return result.data;
}

export function importCompanies(
  db: DatabaseSync,
  companies: CompanyInput[],
  source = "manual",
  now = new Date(),
): ImportResult {
  const seenAt = now.toISOString();
  let imported = 0;
  let updated = 0;
  let duplicates = 0;

  const insert = db.prepare(`
    INSERT INTO companies (
      source, source_id, name, website, canonical_domain, yc_batch, industry,
      team_size, location, hiring_hint, last_seen
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const update = db.prepare(`
    UPDATE companies
    SET name = ?, website = ?, canonical_domain = ?, yc_batch = ?, industry = ?,
        team_size = ?, location = ?, hiring_hint = ?, last_seen = ?
    WHERE id = ?
  `);
  const bySource = db.prepare(
    "SELECT id FROM companies WHERE source = ? AND source_id = ?",
  );
  const byDomain = db.prepare(
    "SELECT id, source, source_id FROM companies WHERE canonical_domain = ?",
  );

  db.exec("BEGIN");
  try {
    for (const company of companies) {
      const website = company.website?.trim() || null;
      const domain = website ? canonicalDomain(website) : null;
      const existingSource = bySource.get(source, company.sourceId) as { id: number } | undefined;
      const existingDomain = domain
        ? (byDomain.get(domain) as { id: number; source: string; source_id: string } | undefined)
        : undefined;

      if (existingSource) {
        update.run(
          company.name,
          website,
          domain,
          company.ycBatch ?? null,
          company.industry ?? null,
          company.teamSize ?? null,
          company.location ?? null,
          company.hiringHint == null ? null : company.hiringHint ? 1 : 0,
          seenAt,
          existingSource.id,
        );
        updated += 1;
        continue;
      }

      if (existingDomain) {
        duplicates += 1;
        continue;
      }

      insert.run(
        source,
        company.sourceId,
        company.name,
        website,
        domain,
        company.ycBatch ?? null,
        company.industry ?? null,
        company.teamSize ?? null,
        company.location ?? null,
        company.hiringHint == null ? null : company.hiringHint ? 1 : 0,
        seenAt,
      );
      imported += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const total = Number(
    (db.prepare("SELECT COUNT(*) AS count FROM companies").get() as { count: number }).count,
  );

  return { imported, updated, duplicates, total };
}

export function listCompanies(db: DatabaseSync): StoredCompany[] {
  const rows = db
    .prepare(
      `SELECT id, source, source_id, name, website, canonical_domain, yc_batch, industry,
              team_size, location, hiring_hint, last_seen
       FROM companies
       ORDER BY name`,
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    id: rowId(row.id as number, "Company id is invalid."),
    source: String(row.source),
    sourceId: String(row.source_id),
    name: String(row.name),
    website: row.website == null ? null : String(row.website),
    canonicalDomain: row.canonical_domain == null ? null : String(row.canonical_domain),
    ycBatch: row.yc_batch == null ? null : String(row.yc_batch),
    industry: row.industry == null ? null : String(row.industry),
    teamSize: row.team_size == null ? null : Number(row.team_size),
    location: row.location == null ? null : String(row.location),
    hiringHint: row.hiring_hint == null ? null : Number(row.hiring_hint) === 1,
    lastSeen: String(row.last_seen),
  }));
}
