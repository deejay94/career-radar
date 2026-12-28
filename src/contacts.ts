import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { canonicalDomain } from "./canonicalDomain.js";
import { defaultRadarDatabasePath, openRadarDatabase, rowId } from "./radarDb.js";
import { recordSourceCheck } from "./sourceRegistry.js";

export type ContactPageFetcher = (url: string) => Promise<Response>;

const catalogPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "contacts.example.json",
);

const nonEmptyString = z.string().min(1);

export const searchContactsQuerySchema = z.strictObject({
  companyId: z.number().int().positive(),
  limit: z.number().int().positive().max(5),
});

export const saveContactInputSchema = z.strictObject({
  companyId: z.number().int().positive(),
  name: nonEmptyString,
  role: nonEmptyString.nullable().optional(),
  profileUrl: nonEmptyString.nullable().optional(),
  businessEmail: nonEmptyString.nullable().optional(),
  verificationStatus: z.enum(["unknown", "publicly_listed", "unverified"]),
  sourceUrl: nonEmptyString,
  observedAt: nonEmptyString,
  fixture: z.boolean(),
});

export type SaveContactInput = z.infer<typeof saveContactInputSchema>;

export class ContactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContactError";
  }
}

const catalogSchema = z.strictObject({
  label: nonEmptyString,
  fixture: z.literal(true),
  contacts: z.array(
    z.strictObject({
      companyDomain: nonEmptyString,
      name: nonEmptyString,
      role: nonEmptyString,
      profileUrl: nonEmptyString,
      businessEmail: nonEmptyString.nullable(),
      verificationStatus: z.enum(["unknown", "publicly_listed", "unverified"]),
      sourceUrl: nonEmptyString,
      observedAt: nonEmptyString,
    }),
  ),
});

function readCatalog(path = catalogPath) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ContactError(`Contact catalog file is missing (${basename(path)}).`);
  }
  const parsed = catalogSchema.safeParse(JSON.parse(text) as unknown);
  if (!parsed.success) {
    throw new ContactError("Contact catalog is invalid.");
  }
  return parsed.data;
}

function looksLikePersonalEmail(email: string): boolean {
  return /@(gmail|yahoo|hotmail|outlook|icloud|me|aol)\./i.test(email);
}

export function searchContacts(
  query: z.infer<typeof searchContactsQuerySchema>,
  databasePath = defaultRadarDatabasePath,
  catalogFile = catalogPath,
) {
  const parsed = searchContactsQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ContactError("Contact search is invalid.");
  }

  const db = openRadarDatabase(databasePath);
  try {
    const company = db
      .prepare("SELECT id, canonical_domain, name, careers_url, website FROM companies WHERE id = ?")
      .get(parsed.data.companyId) as
      | { id: number; canonical_domain: string; name: string; careers_url: string | null; website: string | null }
      | undefined;
    if (!company) {
      throw new ContactError("Company was not found.");
    }

    const persisted = (
      db
        .prepare(
          `SELECT id, company_id, name, role, profile_url, business_email, verification_status, source_url, observed_at, fixture
           FROM contacts WHERE company_id = ? ORDER BY id LIMIT ?`,
        )
        .all(parsed.data.companyId, parsed.data.limit) as Array<{
        id: number;
        company_id: number;
        name: string;
        role: string | null;
        profile_url: string | null;
        business_email: string | null;
        verification_status: string;
        source_url: string;
        observed_at: string;
        fixture: number;
      }>
    ).map((row) => ({
      id: row.id,
      companyId: row.company_id,
      name: row.name,
      role: row.role,
      profileUrl: row.profile_url,
      businessEmail: row.business_email,
      verificationStatus: row.verification_status,
      sourceUrl: row.source_url,
      observedAt: row.observed_at,
      fixture: row.fixture === 1,
    }));

    const catalog = readCatalog(catalogFile);
    const catalogMatches = catalog.contacts
      .filter((contact) => canonicalDomain(contact.companyDomain) === company.canonical_domain)
      .slice(0, parsed.data.limit)
      .map((contact) => ({ ...contact, id: null, fixture: true }));

    return {
      companyId: company.id,
      fixture: true,
      contacts: persisted.length > 0 ? persisted : catalogMatches,
      fallbackContactPage: company.careers_url ?? company.website,
      incomplete: persisted.length === 0 && catalogMatches.length === 0,
    };
  } finally {
    db.close();
  }
}

function jsonLdNodes(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value.flatMap(jsonLdNodes);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const nested = record["@graph"] ? jsonLdNodes(record["@graph"]) : [];
    return [record, ...nested];
  }
  return [];
}

export function parseTeamPageContacts(html: string, sourceUrl: string, observedAt: string) {
  const scripts = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const contacts: Array<{
    name: string;
    role: string | null;
    profileUrl: string | null;
    businessEmail: null;
    verificationStatus: "unknown";
    sourceUrl: string;
    observedAt: string;
    fixture: false;
  }> = [];

  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script[1] ?? "") as unknown;
      for (const node of jsonLdNodes(parsed)) {
        if (!node || typeof node !== "object") {
          continue;
        }
        const record = node as Record<string, unknown>;
        const type = record["@type"];
        const types = Array.isArray(type) ? type : [type];
        if (!types.some((item) => item === "Person")) {
          continue;
        }
        const name = typeof record.name === "string" ? record.name.trim() : "";
        if (!name) {
          continue;
        }
        const role = typeof record.jobTitle === "string" ? record.jobTitle.trim() : null;
        const profileUrl =
          typeof record.url === "string"
            ? record.url
            : typeof record.sameAs === "string"
              ? record.sameAs
              : null;
        contacts.push({
          name,
          role,
          profileUrl,
          businessEmail: null,
          verificationStatus: "unknown",
          sourceUrl,
          observedAt,
          fixture: false,
        });
      }
    } catch {
      /* Page text is untrusted; ignore malformed JSON-LD. */
    }
  }

  return contacts;
}

function teamPageCandidates(website: string | null, careersUrl: string | null): string[] {
  const urls = [website, careersUrl].filter((value): value is string => Boolean(value));
  const extras: string[] = [];
  if (website) {
    try {
      const origin = new URL(website).origin;
      extras.push(`${origin}/team`, `${origin}/about`, `${origin}/company`);
    } catch {
      /* Ignore invalid company URLs. */
    }
  }
  return [...new Set([...urls, ...extras])].slice(0, 4);
}

export async function searchContactsLive(
  query: z.infer<typeof searchContactsQuerySchema>,
  databasePath = defaultRadarDatabasePath,
  catalogFile = catalogPath,
  fetcher: ContactPageFetcher = fetch,
  now = new Date(),
) {
  const baseline = searchContacts(query, databasePath, catalogFile);
  if (!baseline.incomplete) {
    return { ...baseline, errors: [] as string[] };
  }

  const website = baseline.fallbackContactPage;
  const fictionalHost = Boolean(website && (website.includes(".example") || website.includes(".invalid")));
  if (!website || website.includes(".invalid") || (fictionalHost && fetcher === fetch)) {
    return { ...baseline, errors: [] as string[] };
  }

  const errors: string[] = [];
  const observedAt = now.toISOString();
  for (const url of teamPageCandidates(website, baseline.fallbackContactPage)) {
    try {
      const response = await fetcher(url);
      if (!response.ok) {
        errors.push(`Company page request failed with status ${response.status}.`);
        continue;
      }
      const contacts = parseTeamPageContacts(await response.text(), url, observedAt).slice(0, query.limit);
      if (contacts.length > 0) {
        recordSourceCheck("company_site", "ok", null, databasePath, now);
        return {
          ...baseline,
          fixture: false,
          contacts,
          incomplete: false,
          errors,
        };
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Company page request failed.");
    }
  }

  recordSourceCheck(
    "company_site",
    errors.length > 0 ? "error" : "empty",
    errors[0] ?? null,
    databasePath,
    now,
  );
  return { ...baseline, errors };
}

export function saveContact(
  input: SaveContactInput,
  databasePath = defaultRadarDatabasePath,
): { id: number; status: "saved" | "already_saved" } {
  const parsed = saveContactInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ContactError("Contact is invalid.");
  }
  if (parsed.data.businessEmail && looksLikePersonalEmail(parsed.data.businessEmail)) {
    throw new ContactError("Personal email addresses are not stored.");
  }
  if (parsed.data.businessEmail && parsed.data.verificationStatus === "unknown") {
    throw new ContactError("A business email must be marked publicly_listed or unverified.");
  }

  const db = openRadarDatabase(databasePath);
  try {
    const company = db.prepare("SELECT id FROM companies WHERE id = ?").get(parsed.data.companyId);
    if (!company) {
      throw new ContactError("Company was not found.");
    }

    const profileUrl = parsed.data.profileUrl ?? null;
    if (profileUrl) {
      const existing = db
        .prepare("SELECT id FROM contacts WHERE company_id = ? AND profile_url = ?")
        .get(parsed.data.companyId, profileUrl) as { id: number } | undefined;
      if (existing) {
        return { id: existing.id, status: "already_saved" };
      }
    }

    const inserted = db
      .prepare(
        `INSERT INTO contacts (
           company_id, name, role, profile_url, business_email, verification_status, source_url, observed_at, fixture
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.data.companyId,
        parsed.data.name,
        parsed.data.role ?? null,
        profileUrl,
        parsed.data.businessEmail ?? null,
        parsed.data.verificationStatus,
        parsed.data.sourceUrl,
        parsed.data.observedAt,
        parsed.data.fixture ? 1 : 0,
      );
    return { id: rowId(inserted.lastInsertRowid, "Contact could not be saved."), status: "saved" };
  } finally {
    db.close();
  }
}

export function listContacts(databasePath = defaultRadarDatabasePath) {
  const db = openRadarDatabase(databasePath);
  try {
    return db
      .prepare(
        `SELECT id, company_id, name, role, profile_url, business_email, verification_status, source_url, observed_at, fixture
         FROM contacts ORDER BY id`,
      )
      .all();
  } finally {
    db.close();
  }
}
