import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { saveCompany } from "../dist/companies.js";
import { fetchGreenhouseJobs, GreenhouseSearchError } from "../dist/greenhouseJobs.js";
import { fetchLeverJobs, LeverSearchError } from "../dist/leverJobs.js";
import { fetchWhoIsHiringJobs, parseWhoIsHiringComment } from "../dist/hnJobs.js";
import { linkRecommendationsToCompanies, listJobsForCompany, saveStoredJob } from "../dist/jobs.js";
import { saveJob } from "../dist/saveJob.js";
import { searchCompanyJobs } from "../dist/searchCompanyJobs.js";
import { searchJobs } from "../dist/searchJobs.js";
import { JOBICY_URLS, REMOTIVE_URL } from "../dist/discoverJobs.js";

const directory = mkdtempSync(join(tmpdir(), "career-radar-jobs-"));
const now = new Date("2026-12-18T18:00:00.000Z");
const greenhouseFixture = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "greenhouse.example.json"), "utf8"),
) as unknown;
const leverFixture = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "lever.example.json"), "utf8"),
) as unknown;

after(() => {
  rmSync(directory, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function saveFixtureCompany(path: string) {
  return saveCompany(
    {
      company: {
        name: "Lumenstack",
        website: "https://lumenstack.example",
        industry: "developer tools",
        fixture: true,
      },
      evidence: [
        {
          sourceUrl: "https://lumenstack.example/about",
          observedAt: "2026-12-18",
          claim: "Lumenstack is a fictional developer-tools company.",
          sourceType: "company_site",
          fixture: true,
        },
      ],
      fitCategory: "strong",
      fitRationale: "Developer tools match the fictional TypeScript profile.",
      unknowns: "Live hiring status is unverified.",
    },
    path,
    now,
  );
}

describe("searchJobs company filter", () => {
  it("returns only listings for the requested company", async () => {
    const listings = await searchJobs(
      { company: "Lumenstack", limit: 10 },
      async (url) => {
        if (String(url) === JOBICY_URLS[0]) {
          return jsonResponse({
            jobs: [
              {
                id: "ls-1",
                url: "https://jobs.example/lumenstack",
                jobTitle: "Product Engineer",
                companyName: "Lumenstack",
                jobGeo: "USA",
                jobExcerpt: "TypeScript",
                pubDate: "2026-12-18T12:00:00.000Z",
              },
              {
                id: "other",
                url: "https://jobs.example/other",
                jobTitle: "Product Engineer",
                companyName: "Northwind",
                jobGeo: "USA",
                jobExcerpt: "TypeScript",
                pubDate: "2026-12-18T12:00:00.000Z",
              },
            ],
          });
        }
        return jsonResponse({ jobs: [] });
      },
      now,
    );

    assert.deepEqual(
      listings.map((listing) => listing.key),
      ["jobicy:ls-1"],
    );
  });
});

describe("greenhouse adapter", () => {
  it("keeps two same-title jobs and missing compensation", async () => {
    const listings = await fetchGreenhouseJobs("lumenstack", "Lumenstack", async () =>
      jsonResponse(greenhouseFixture),
    );
    assert.equal(listings.length, 2);
    assert.equal(listings[0]?.title, "Product Engineer");
    assert.equal(listings[1]?.title, "Product Engineer");
    assert.equal(listings[0]?.key, "greenhouse:lumenstack:101");
    assert.equal(listings[1]?.key, "greenhouse:lumenstack:102");
  });

  it("returns an empty list for a valid empty board", async () => {
    const listings = await fetchGreenhouseJobs("empty", "Lumenstack", async () =>
      jsonResponse({ jobs: [] }),
    );
    assert.deepEqual(listings, []);
  });

  it("reports an upstream failure instead of an empty list", async () => {
    await assert.rejects(
      fetchGreenhouseJobs("lumenstack", "Lumenstack", async () => new Response("nope", { status: 429 })),
      (error: unknown) => {
        assert.ok(error instanceof GreenhouseSearchError);
        assert.equal(error.status, 429);
        return true;
      },
    );
  });
});

describe("lever adapter", () => {
  it("keeps two same-title jobs and missing compensation", async () => {
    const listings = await fetchLeverJobs("lumenstack", "Lumenstack", async () => jsonResponse(leverFixture));
    assert.equal(listings.length, 2);
    assert.equal(listings[0]?.title, "Product Engineer");
    assert.equal(listings[1]?.title, "Product Engineer");
    assert.equal(listings[0]?.key, "lever:lumenstack:lv-201");
    assert.equal(listings[0]?.compensation, undefined);
    assert.equal(listings[1]?.compensation, "USD 160000–190000 / year");
  });

  it("returns an empty list for a valid empty board", async () => {
    const listings = await fetchLeverJobs("empty", "Lumenstack", async () => jsonResponse([]));
    assert.deepEqual(listings, []);
  });

  it("reports an upstream failure instead of an empty list", async () => {
    await assert.rejects(
      fetchLeverJobs("lumenstack", "Lumenstack", async () => new Response("nope", { status: 429 })),
      (error: unknown) => {
        assert.ok(error instanceof LeverSearchError);
        assert.equal(error.status, 429);
        return true;
      },
    );
  });
});

describe("hacker news adapter", () => {
  it("parses a conventional Who's Hiring comment", () => {
    assert.deepEqual(parseWhoIsHiringComment("Lumenstack | Product Engineer | Remote US | Full-time"), {
      company: "Lumenstack",
      title: "Product Engineer",
      location: "Remote US",
    });
  });

  it("reads a bounded Who's Hiring thread", async () => {
    const listings = await fetchWhoIsHiringJobs(async (url) => {
      if (url.endsWith("/user/whoishiring.json")) {
        return jsonResponse({ submitted: [11, 10] });
      }
      if (url.endsWith("/item/11.json")) {
        return jsonResponse({ id: 11, title: "Ask HN: Who wants to be hired?" });
      }
      if (url.endsWith("/item/10.json")) {
        return jsonResponse({
          id: 10,
          title: "Ask HN: Who is hiring? (December 2026)",
          kids: [21, 22],
        });
      }
      if (url.endsWith("/item/21.json")) {
        return jsonResponse({
          id: 21,
          text: "Lumenstack | Product Engineer | Remote US",
          time: 1766068800,
        });
      }
      return jsonResponse({ id: 22, deleted: true });
    });
    assert.equal(listings.length, 1);
    assert.equal(listings[0]?.key, "hackernews:21");
  });
});

describe("company job search and linking", () => {
  it("records confirmed openings and does not duplicate jobs on rerun", async () => {
    const radarPath = join(directory, "confirmed.sqlite");
    const company = saveFixtureCompany(radarPath);
    const fetchers = {
      databasePath: radarPath,
      now,
      boardFetcher: async () => jsonResponse({ jobs: [] }),
      greenhouseFetcher: async () => jsonResponse(greenhouseFixture),
      hnFetcher: async (url: string) => {
        if (url.endsWith("/user/whoishiring.json")) {
          return jsonResponse({ submitted: [10] });
        }
        if (url.endsWith("/item/10.json")) {
          return jsonResponse({ id: 10, title: "Ask HN: Who is hiring?", kids: [] });
        }
        return jsonResponse({});
      },
    };

    const first = await searchCompanyJobs(
      { companyId: company.id, limit: 10, greenhouseBoard: "lumenstack", includeHackerNews: true },
      fetchers,
    );
    const second = await searchCompanyJobs(
      { companyId: company.id, limit: 10, greenhouseBoard: "lumenstack", includeHackerNews: true },
      fetchers,
    );

    assert.equal(first.outcome, "confirmed_matching_openings");
    assert.equal(first.listings.length, 2);
    assert.equal(second.listings.length, 2);
    assert.equal(listJobsForCompany(company.id, radarPath).length, 2);
  });

  it("returns no_matching_openings when checked sources succeed with zero matches", async () => {
    const radarPath = join(directory, "none.sqlite");
    const company = saveFixtureCompany(radarPath);
    const result = await searchCompanyJobs(
      { companyId: company.id, limit: 5, includeHackerNews: true },
      {
        databasePath: radarPath,
        now,
        boardFetcher: async (url) => {
          if (String(url) === REMOTIVE_URL || String(url).includes("jobicy")) {
            return jsonResponse({ jobs: [] });
          }
          return jsonResponse({ jobs: [] });
        },
        hnFetcher: async (url) => {
          if (url.endsWith("/user/whoishiring.json")) {
            return jsonResponse({ submitted: [10] });
          }
          if (url.endsWith("/item/10.json")) {
            return jsonResponse({ id: 10, title: "Ask HN: Who is hiring?", kids: [] });
          }
          return jsonResponse({});
        },
      },
    );
    assert.equal(result.outcome, "no_matching_openings");
    assert.deepEqual(result.errors, []);
  });

  it("records Lever openings without duplicating them on rerun", async () => {
    const radarPath = join(directory, "lever.sqlite");
    const company = saveFixtureCompany(radarPath);
    const fetchers = {
      databasePath: radarPath,
      now,
      boardFetcher: async () => jsonResponse({ jobs: [] }),
      leverFetcher: async () => jsonResponse(leverFixture),
      hnFetcher: async (url: string) => {
        if (url.endsWith("/user/whoishiring.json")) {
          return jsonResponse({ submitted: [10] });
        }
        if (url.endsWith("/item/10.json")) {
          return jsonResponse({ id: 10, title: "Ask HN: Who is hiring?", kids: [] });
        }
        return jsonResponse({});
      },
    };
    const first = await searchCompanyJobs(
      { companyId: company.id, limit: 10, leverSite: "lumenstack", includeHackerNews: true },
      fetchers,
    );
    const second = await searchCompanyJobs(
      { companyId: company.id, limit: 10, leverSite: "lumenstack", includeHackerNews: true },
      fetchers,
    );
    assert.equal(first.outcome, "confirmed_matching_openings");
    assert.equal(first.listings.length, 2);
    assert.equal(second.listings.length, 2);
    assert.equal(listJobsForCompany(company.id, radarPath).length, 2);
  });

  it("returns incomplete when a source fails and no listing is confirmed", async () => {
    const radarPath = join(directory, "incomplete.sqlite");
    const company = saveFixtureCompany(radarPath);
    const result = await searchCompanyJobs(
      { companyId: company.id, limit: 5, greenhouseBoard: "lumenstack", includeHackerNews: false },
      {
        databasePath: radarPath,
        now,
        boardFetcher: async () => jsonResponse({ jobs: [] }),
        greenhouseFetcher: async () => new Response("blocked", { status: 503 }),
      },
    );
    assert.equal(result.outcome, "incomplete");
    assert.match(result.errors[0] ?? "", /Greenhouse request failed with status 503/);
  });

  it("links existing recommendations to companies without dropping rows", () => {
    const radarPath = join(directory, "link-radar.sqlite");
    const recPath = join(directory, "link-recs.sqlite");
    saveJob(
      {
        listing: {
          source: "jobicy",
          key: "jobicy:legacy-1",
          company: "Civis Analytics",
          title: "Software Engineer",
          postingUrl: "https://jobs.example/civis",
        },
        fit: "Existing assessment",
        gaps: "Pay unknown",
      },
      recPath,
    );

    const first = linkRecommendationsToCompanies(radarPath, recPath);
    const second = linkRecommendationsToCompanies(radarPath, recPath);
    const recDb = new DatabaseSync(recPath);
    const rows = recDb.prepare("SELECT id, company, company_id, fit FROM recommendations").all() as Array<{
      id: number;
      company: string;
      company_id: number;
      fit: string;
    }>;
    recDb.close();

    assert.equal(first.linked, 1);
    assert.equal(second.linked, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.fit, "Existing assessment");
    assert.equal(typeof rows[0]?.company_id, "number");
    assert.equal(saveStoredJob({ provider: "jobicy", externalId: "legacy-1", companyId: rows[0]?.company_id }, radarPath).status, "already_saved");
  });
});
