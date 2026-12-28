import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { saveCompany } from "../dist/companies.js";
import { ContactError, parseTeamPageContacts, saveContact, searchContacts, searchContactsLive } from "../dist/contacts.js";
import { parseWhoIsHiringComment } from "../dist/hnJobs.js";
import { getOutreachContext, OutreachError, saveOutreachDraft } from "../dist/outreach.js";
import { recordActivity } from "../dist/activity.js";
import { listReviewQueue } from "../dist/reviewQueue.js";
import { recordHandoff } from "../dist/activity.js";

const directory = mkdtempSync(join(tmpdir(), "career-radar-outreach-"));
const databasePath = join(directory, "radar.sqlite");
const contactCatalog = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "contacts.example.json");

after(() => {
  rmSync(directory, { recursive: true, force: true });
});

function saveLumenstack() {
  return saveCompany(
    {
      company: {
        name: "Lumenstack",
        website: "https://lumenstack.example",
        industry: "developer tools",
        careersUrl: "https://lumenstack.example/careers",
        fixture: true,
      },
      evidence: [
        {
          sourceUrl: "https://lumenstack.example/about",
          observedAt: "2026-12-18",
          claim: "Lumenstack builds TypeScript developer tools.",
          sourceType: "company_site",
          fixture: true,
        },
      ],
      fitCategory: "strong",
      fitRationale: "Developer tools match the fictional TypeScript profile.",
      unknowns: "No confirmed opening in this fixture.",
    },
    databasePath,
  );
}

describe("hn parser hardening", () => {
  it("ignores comments whose role field is a URL", () => {
    assert.equal(parseWhoIsHiringComment("FUTO | https://futo.tech/ | Remote"), null);
  });
});

describe("contacts", () => {
  it("returns a fictional contact without inventing an email", () => {
    const company = saveLumenstack();
    const result = searchContacts({ companyId: company.id, limit: 2 }, databasePath);
    assert.equal(result.contacts[0]?.name, "Avery Chen");
    assert.equal(result.contacts[0]?.businessEmail, null);
  });

  it("saves a sourced contact once and rejects personal email", () => {
    const saved = saveContact(
      {
        companyId: 1,
        name: "Avery Chen",
        role: "Co-founder and CTO",
        profileUrl: "https://lumenstack.example/team/avery-chen",
        businessEmail: null,
        verificationStatus: "unknown",
        sourceUrl: "https://lumenstack.example/team",
        observedAt: "2026-12-18",
        fixture: true,
      },
      databasePath,
    );
    const again = saveContact(
      {
        companyId: 1,
        name: "Avery Chen",
        role: "Co-founder and CTO",
        profileUrl: "https://lumenstack.example/team/avery-chen",
        businessEmail: null,
        verificationStatus: "unknown",
        sourceUrl: "https://lumenstack.example/team",
        observedAt: "2026-12-18",
        fixture: true,
      },
      databasePath,
    );
    assert.equal(saved.status, "saved");
    assert.equal(again.status, "already_saved");
    assert.throws(
      () =>
        saveContact(
          {
            companyId: 1,
            name: "Avery Chen",
            businessEmail: "avery@gmail.com",
            verificationStatus: "unverified",
            sourceUrl: "https://lumenstack.example/team",
            observedAt: "2026-12-18",
            fixture: true,
          },
          databasePath,
        ),
      (error: unknown) => {
        assert.ok(error instanceof ContactError);
        return true;
      },
    );
  });

  it("marks research incomplete when no contact is known", () => {
    const otherPath = join(directory, "empty-contact.sqlite");
    const company = saveCompany(
      {
        company: { name: "Quiet Circuit", website: "https://quietcircuit.example", fixture: true },
        evidence: [
          {
            sourceUrl: "https://quietcircuit.example",
            observedAt: "2026-12-18",
            claim: "Quiet Circuit has a public homepage.",
            sourceType: "company_site",
            fixture: true,
          },
        ],
        fitCategory: "insufficient_evidence",
        fitRationale: "The homepage does not list a team.",
        unknowns: "Leadership is unknown.",
      },
      otherPath,
    );
    const result = searchContacts({ companyId: company.id, limit: 2 }, otherPath);
    assert.equal(result.incomplete, true);
    assert.equal(result.fallbackContactPage, "https://quietcircuit.example");
  });

  it("reads a named person from public JSON-LD and does not invent an email", async () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "Person",
      name: "Riley Cho",
      jobTitle: "CTO",
      url: "https://northwind.example/team/riley-cho",
    })}</script>`;
    const parsed = parseTeamPageContacts(html, "https://northwind.example/team", "2026-12-21");
    assert.equal(parsed[0]?.name, "Riley Cho");
    assert.equal(parsed[0]?.businessEmail, null);

    const livePath = join(directory, "team-page.sqlite");
    const company = saveCompany(
      {
        company: { name: "Northwind Labs", website: "https://northwind.example" },
        evidence: [
          {
            sourceUrl: "https://northwind.example",
            observedAt: "2026-12-21",
            claim: "Northwind Labs has a public homepage.",
            sourceType: "company_site",
            fixture: false,
          },
        ],
        fitCategory: "potential",
        fitRationale: "The homepage is public.",
        unknowns: "Leadership was not confirmed before the team page check.",
      },
      livePath,
    );
    const result = await searchContactsLive(
      { companyId: company.id, limit: 2 },
      livePath,
      contactCatalog,
      async () => new Response(html, { status: 200 }),
    );
    assert.equal(result.incomplete, false);
    assert.equal(result.contacts[0]?.name, "Riley Cho");
    assert.equal(result.contacts[0]?.businessEmail, null);
  });
});

describe("outreach drafts", () => {
  it("saves a speculative draft as pending review and rejects unsupported claims", () => {
    const context = getOutreachContext({ companyId: 1, contactId: 1 }, databasePath);
    assert.equal(context.speculative, true);
    const draft = saveOutreachDraft(
      {
        companyId: 1,
        contactId: 1,
        channel: "linkedin",
        body: "I saw Lumenstack's TypeScript tracing work. I built a professional TypeScript/React booking app and would like to connect.",
        evidenceRefs: ["company:1", "contact:1", "profile:evidence:0"],
      },
      databasePath,
    );
    const again = saveOutreachDraft(
      {
        companyId: 1,
        contactId: 1,
        channel: "linkedin",
        body: "A later draft should not replace the first.",
        evidenceRefs: ["company:1"],
      },
      databasePath,
    );
    assert.equal(draft.status, "saved");
    assert.equal(draft.reviewStatus, "pending_review");
    assert.equal(again.status, "already_saved");
    assert.throws(
      () =>
        saveOutreachDraft(
          {
            companyId: 1,
            channel: "email",
            body: "I applied yesterday and we spoke last week.",
            evidenceRefs: ["company:1"],
          },
          databasePath,
        ),
      (error: unknown) => {
        assert.ok(error instanceof OutreachError);
        return true;
      },
    );
  });
});

describe("review queue", () => {
  it("lists a networking lead with contact, draft, and recorded activity", () => {
    recordActivity(
      {
        companyId: 1,
        kind: "outreach",
        status: "draft_ready",
        notes: "LinkedIn draft waiting for review.",
      },
      databasePath,
    );
    const queue = listReviewQueue(databasePath);
    assert.equal(queue[0]?.name, "Lumenstack");
    assert.equal(queue[0]?.leadKind, "networking");
    assert.equal((queue[0]?.contacts as unknown[]).length, 1);
    assert.equal((queue[0]?.drafts as unknown[]).length, 1);
  });

  it("does not repeat the same handoff key", () => {
    const first = recordHandoff("run-1:job-matching:1", "job-matching", 1, "research contacts", databasePath);
    const second = recordHandoff("run-1:job-matching:1", "job-matching", 1, "research contacts", databasePath);
    assert.equal(first.status, "saved");
    assert.equal(second.status, "already_saved");
  });
});
