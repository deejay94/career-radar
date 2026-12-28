import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { canonicalDomain } from "../dist/canonicalDomain.js";
import {
  CompanyError,
  countCompanies,
  getCompany,
  saveCompany,
  searchLiveStartups,
  searchStartups,
} from "../dist/companies.js";
import { listSourceRegistry } from "../dist/sourceRegistry.js";

const directory = mkdtempSync(join(tmpdir(), "career-radar-companies-"));
const databasePath = join(directory, "radar.sqlite");
const catalogFile = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "startups.example.json");

after(() => {
  rmSync(directory, { recursive: true, force: true });
});

function saveLumenstack(path = databasePath) {
  return saveCompany(
    {
      company: {
        name: "Lumenstack",
        website: "https://www.lumenstack.example",
        description: "Developer tools for tracing TypeScript services.",
        industry: "developer tools",
        stage: "Series A",
        employeeRange: "25-40",
        careersUrl: "https://www.lumenstack.example/careers",
        source: "fixture_catalog",
        fixture: true,
      },
      evidence: [
        {
          sourceUrl: "https://www.lumenstack.example/about",
          observedAt: "2026-12-18",
          claim: "Lumenstack describes itself as a Series A developer-tools company.",
          sourceType: "company_site",
          fixture: true,
        },
      ],
      fitCategory: "strong",
      fitRationale:
        "Lumenstack is a Series A developer-tools company, and the fictional profile includes professional TypeScript work.",
      unknowns: "Funding amount is not listed.",
    },
    path,
    new Date("2026-12-18T18:00:00.000Z"),
  );
}

describe("canonicalDomain", () => {
  it("strips protocol, path, and www", () => {
    assert.equal(canonicalDomain("https://www.Lumenstack.example/about"), "lumenstack.example");
    assert.equal(canonicalDomain("lumenstack.example"), "lumenstack.example");
  });
});

describe("searchStartups", () => {
  it("returns fictional catalog companies and keeps unknown fields null", () => {
    const result = searchStartups({ query: "Quiet Circuit", limit: 5 }, databasePath);
    assert.equal(result.fixture, true);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0]?.name, "Quiet Circuit");
    assert.equal(result.results[0]?.stage, null);
    assert.equal(result.results[0]?.employeeRange, null);
    assert.equal(result.results[0]?.fundingAmount, null);
    assert.equal(result.results[0]?.id, null);
    assert.equal(result.results[0]?.fixture, true);
  });

  it("collapses catalog rows that share a canonical domain", () => {
    const result = searchStartups({ query: "Lumenstack", limit: 10 }, databasePath);
    assert.deepEqual(
      result.results.map((company) => company.canonicalDomain),
      ["lumenstack.example"],
    );
  });

  it("filters by industry and respects the result limit", () => {
    const result = searchStartups({ industry: "developer tools", limit: 1 }, databasePath);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0]?.industry, "developer tools");
  });
});

describe("searchLiveStartups", () => {
  it("uses Hacker News as the live fallback and rechecks a saved company by name", async () => {
    const livePath = join(directory, "live.sqlite");
    saveLumenstack(livePath);
    const result = await searchLiveStartups(
      { query: "Lumenstack", limit: 5 },
      livePath,
      catalogFile,
      async (url) => {
        if (url.endsWith("/user/whoishiring.json")) {
          return new Response(JSON.stringify({ submitted: [10] }), { status: 200 });
        }
        if (url.endsWith("/item/10.json")) {
          return new Response(
            JSON.stringify({ id: 10, title: "Ask HN: Who is hiring?", kids: [21] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: 21,
            text: "Lumenstack | Product Engineer | Remote US | https://lumenstack.example",
            time: 1766068800,
          }),
          { status: 200 },
        );
      },
      new Date("2026-12-21T18:00:00.000Z"),
    );

    assert.equal(result.source, "hackernews");
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0]?.id, 1);
    assert.equal(result.results[0]?.name, "Lumenstack");
    assert.equal(result.errors.length, 0);
    assert.equal(getCompany(1, livePath).lastCheckedAt, "2026-12-21T18:00:00.000Z");
  });

  it("returns a live Hacker News company without inventing stage or funding", async () => {
    const livePath = join(directory, "hn-new.sqlite");
    const result = await searchLiveStartups(
      { query: "Northwind", limit: 5 },
      livePath,
      catalogFile,
      async (url) => {
        if (url.endsWith("/user/whoishiring.json")) {
          return new Response(JSON.stringify({ submitted: [10] }), { status: 200 });
        }
        if (url.endsWith("/item/10.json")) {
          return new Response(
            JSON.stringify({ id: 10, title: "Ask HN: Who is hiring?", kids: [21] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: 21,
            text: "Northwind Labs | Software Engineer | Remote US | https://northwind.example",
            time: 1766068800,
          }),
          { status: 200 },
        );
      },
    );

    assert.equal(result.fixture, false);
    assert.equal(result.results[0]?.name, "Northwind Labs");
    assert.equal(result.results[0]?.stage, null);
    assert.equal(result.results[0]?.fundingAmount, null);
    assert.equal(result.results[0]?.source, "hackernews");
  });

  it("records a Hacker News failure separately from an empty catalog match", async () => {
    const livePath = join(directory, "hn-fail.sqlite");
    const result = await searchLiveStartups(
      { query: "NoSuchStartup", limit: 5 },
      livePath,
      catalogFile,
      async () => new Response("nope", { status: 503 }),
    );
    assert.equal(result.results.length, 0);
    assert.match(result.errors[0] ?? "", /Hacker News request failed with status 503/);
    const hn = listSourceRegistry(livePath).find((entry) => entry.id === "hackernews");
    assert.equal(hn?.status, "error");
  });
});

describe("saveCompany", () => {
  it("saves a company once and keeps the first assessment on a duplicate domain", () => {
    const first = saveLumenstack();
    const second = saveCompany(
      {
        company: {
          name: "Lumenstack Inc",
          website: "https://lumenstack.example/about",
          industry: "developer tools",
          fixture: true,
        },
        evidence: [
          {
            sourceUrl: "https://lumenstack.example/about",
            observedAt: "2026-12-19",
            claim: "A later observation of the same domain.",
            sourceType: "company_site",
            fixture: true,
          },
        ],
        fitCategory: "low",
        fitRationale: "This later assessment should not replace the first.",
        unknowns: "Different unknowns",
      },
      databasePath,
    );

    assert.deepEqual(first, { id: 1, status: "saved", canonicalDomain: "lumenstack.example" });
    assert.deepEqual(second, { id: 1, status: "already_saved", canonicalDomain: "lumenstack.example" });
    assert.equal(countCompanies(databasePath), 1);

    const saved = getCompany(1, databasePath);
    assert.equal(saved.fitCategory, "strong");
    assert.equal(saved.reviewStatus, "new");
    assert.equal(saved.fundingAmount, null);
    assert.equal(saved.evidence.length, 2);
  });

  it("keeps distinct companies with different domains", () => {
    const otherPath = join(directory, "distinct.sqlite");
    saveLumenstack(otherPath);
    const harbor = saveCompany(
      {
        company: {
          name: "Harbor Classroom",
          website: "https://harborclassroom.example",
          industry: "education technology",
          stage: "Seed",
          fixture: true,
        },
        evidence: [
          {
            sourceUrl: "https://harborclassroom.example/about",
            observedAt: "2026-12-18",
            claim: "Harbor Classroom is a seed-stage education technology company.",
            sourceType: "company_site",
            fixture: true,
          },
        ],
        fitCategory: "potential",
        fitRationale:
          "Harbor Classroom is an education technology company, and the fictional profile targets that industry.",
        unknowns: "The careers page was not checked in this save.",
      },
      otherPath,
    );

    assert.equal(harbor.status, "saved");
    assert.equal(countCompanies(otherPath), 2);
  });

  it("does not overwrite review status when the same company is saved again", () => {
    const reviewPath = join(directory, "review.sqlite");
    saveLumenstack(reviewPath);
    const db = new DatabaseSync(reviewPath);
    db.prepare("UPDATE companies SET review_status = ? WHERE id = ?").run("shortlisted", 1);
    db.close();

    saveLumenstack(reviewPath);
    assert.equal(getCompany(1, reviewPath).reviewStatus, "shortlisted");
  });

  it("saves an unresolved Hacker News company by provider id and does not duplicate it", () => {
    const aliasPath = join(directory, "alias.sqlite");
    const first = saveCompany(
      {
        company: {
          name: "Northwind Labs",
          provider: "hackernews",
          externalId: "21",
          source: "hackernews",
        },
        evidence: [
          {
            sourceUrl: "https://news.ycombinator.com/item?id=21",
            observedAt: "2026-12-21",
            claim: "Northwind Labs posted a Software Engineer role.",
            sourceType: "hackernews",
            fixture: false,
          },
        ],
        fitCategory: "insufficient_evidence",
        fitRationale: "The post names the company and role, but stage and size are unknown.",
        unknowns: "Website, stage, and funding are unknown.",
      },
      aliasPath,
    );
    const second = saveCompany(
      {
        company: {
          name: "Northwind Labs",
          provider: "hackernews",
          externalId: "21",
          website: "https://northwind.example",
        },
        evidence: [
          {
            sourceUrl: "https://news.ycombinator.com/item?id=21",
            observedAt: "2026-12-22",
            claim: "A later observation of the same Hacker News post.",
            sourceType: "hackernews",
            fixture: false,
          },
        ],
        fitCategory: "low",
        fitRationale: "This later assessment should not replace the first.",
        unknowns: "Different unknowns",
      },
      aliasPath,
    );
    assert.equal(first.status, "saved");
    assert.equal(second.status, "already_saved");
    assert.equal(second.id, first.id);
    assert.equal(countCompanies(aliasPath), 1);
    assert.equal(getCompany(first.id, aliasPath).fitCategory, "insufficient_evidence");
  });

  it("rejects a company with no domain or website", () => {
    assert.throws(
      () =>
        saveCompany(
          {
            company: { name: "No Domain Co" },
            evidence: [
              {
                sourceUrl: "https://example.invalid/none",
                observedAt: "2026-12-18",
                claim: "Missing identity.",
                sourceType: "manual",
                fixture: true,
              },
            ],
            fitCategory: "insufficient_evidence",
            fitRationale: "No website was provided.",
            unknowns: "Domain is unknown.",
          },
          databasePath,
        ),
      (error: unknown) => {
        assert.ok(error instanceof CompanyError);
        assert.match(error.message, /domain or website/);
        return true;
      },
    );
  });
});

describe("getCompany", () => {
  it("returns a persisted company with evidence", () => {
    const lookupPath = join(directory, "lookup.sqlite");
    const saved = saveLumenstack(lookupPath);
    const company = getCompany(saved.id, lookupPath);
    assert.equal(company.name, "Lumenstack");
    assert.equal(company.evidence[0]?.fixture, true);
  });

  it("reports a missing company", () => {
    assert.throws(
      () => getCompany(99, databasePath),
      (error: unknown) => {
        assert.ok(error instanceof CompanyError);
        assert.equal(error.message, "Company was not found.");
        return true;
      },
    );
  });
});
