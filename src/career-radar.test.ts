import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { CandidateProfileError, getCandidateProfile } from "./getCandidateProfile.ts";
import { saveJob } from "../dist/saveJob.js";
import { listRecommendations } from "../dist/recommendations.js";
import { JobSearchError, searchJobs } from "../dist/searchJobs.js";
import { JOBICY_URLS, REMOTIVE_URL } from "../dist/discoverJobs.js";

const now = new Date("2026-12-18T18:00:00.000Z");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jobicy(overrides: Record<string, unknown> = {}) {
  return {
    id: "platform",
    url: "https://jobs.example/platform",
    jobTitle: "Product Engineer",
    companyName: "Northwind",
    jobGeo: "USA",
    jobExcerpt: "TypeScript",
    pubDate: "2026-12-18T12:00:00.000Z",
    salaryMin: 180000,
    salaryMax: 220000,
    salaryCurrency: "USD",
    salaryPeriod: "yearly",
    ...overrides,
  };
}

function boards(jobsByUrl: Record<string, unknown[]>) {
  return async (url: string | URL | Request) => {
    const target = String(url);
    const jobs = jobsByUrl[target] ?? [];
    return jsonResponse({ jobs });
  };
}

describe("getCandidateProfile", () => {
  it("reads the fictional profile into roles, preferences, and evidence", () => {
    const profile = getCandidateProfile();

    assert.equal(profile.targetRoles[0], "Software Engineer");
    assert.equal(profile.preferences.minimumBasePay, 150000);
    assert.equal(profile.preferences.industries?.[0], "AI");
    assert.equal(profile.evidence[1]?.technologies[0], "Python");
    assert.equal(profile.evidence[1]?.setting, "personal");
  });

  it("reports a missing file without reading personal data", () => {
    const directory = mkdtempSync(join(tmpdir(), "career-radar-profile-"));
    const profilePath = join(directory, "missing.json");

    try {
      assert.throws(
        () => getCandidateProfile(profilePath),
        (error: unknown) => {
          assert.ok(error instanceof CandidateProfileError);
          assert.equal(error.message, "Candidate profile file is missing (missing.json).");
          return true;
        },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a malformed profile without echoing file contents", () => {
    const directory = mkdtempSync(join(tmpdir(), "career-radar-profile-"));
    const secret = "secret-salary-word";
    const profilePath = join(directory, "bad.json");
    const profile = {
      targetRoles: ["Product Engineer"],
      preferences: {
        workplace: "remote",
        location: "United States",
        minimumBasePay: secret,
      },
      evidence: [
        {
          built: "A scheduling app",
          technologies: ["TypeScript"],
          setting: "professional",
          timeframe: "2021-2024",
        },
      ],
    };

    try {
      writeFileSync(profilePath, JSON.stringify(profile));
      assert.throws(
        () => getCandidateProfile(profilePath),
        (error: unknown) => {
          assert.ok(error instanceof CandidateProfileError);
          assert.match(error.message, /preferences\.minimumBasePay: expected number/);
          assert.equal(error.message.includes(secret), false);
          return true;
        },
      );

      writeFileSync(profilePath, `{ "note": "${secret}"`);
      assert.throws(
        () => getCandidateProfile(profilePath),
        (error: unknown) => {
          assert.ok(error instanceof CandidateProfileError);
          assert.equal(error.message, "Candidate profile file is not valid JSON (bad.json).");
          assert.equal(error.message.includes(secret), false);
          return true;
        },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("searchJobs", () => {
  it("returns matching roles from Jobicy and Remotive", async () => {
    const requested: string[] = [];
    const listings = await searchJobs(
      { titleTerms: ["Engineer"], limit: 10 },
      async (url) => {
        requested.push(String(url));
        if (String(url) === REMOTIVE_URL) {
          return jsonResponse({
            jobs: [
              {
                id: 9,
                url: "https://remotive.com/remote-jobs/example-9",
                title: "Field Engineer",
                company_name: "Contoso",
                candidate_required_location: "USA",
                publication_date: "2026-12-18T10:00:00",
                salary: "$160k - $190k",
              },
              {
                id: 10,
                url: "https://remotive.com/remote-jobs/example-10",
                title: "Office Manager",
                company_name: "Contoso",
                candidate_required_location: "USA",
                publication_date: "2026-12-18T10:00:00",
                salary: "",
              },
            ],
          });
        }
        if (String(url) === JOBICY_URLS[0]) {
          return jsonResponse({
            jobs: [
              jobicy(),
              jobicy({
                id: "old",
                jobTitle: "Product Engineer",
                pubDate: "2026-12-10T12:00:00.000Z",
              }),
              jobicy({ id: "sales", jobTitle: "Sales Engineer" }),
              jobicy({ id: "brazil", jobGeo: "Brazil", jobTitle: "Product Engineer" }),
              jobicy({ id: "poland", jobGeo: "Poland", jobTitle: "Senior Software Engineer (Poland, Remote, B2B)" }),
              jobicy({ id: "intern", jobTitle: "Software Engineering Internship" }),
              jobicy({ id: "designer", jobTitle: "Forward Deployed Product Designer" }),
            ],
          });
        }
        return jsonResponse({ jobs: [] });
      },
      now,
    );

    assert.deepEqual(requested, [...JOBICY_URLS, REMOTIVE_URL]);
    assert.deepEqual(
      listings.map((listing) => listing.key),
      ["jobicy:platform", "remotive:9"],
    );
    assert.equal(listings[0]?.reportedPay?.summary, "USD 180k–220k / yr");
    assert.equal(listings[1]?.location, "Remote, USA");
    assert.equal(listings[0]?.excerpt, "TypeScript");
  });

  it("returns an empty list when the boards have no matches", async () => {
    const emptyBoard = await searchJobs({ limit: 5 }, boards({}), now);
    const noTitleMatch = await searchJobs(
      { titleTerms: ["Zebra"], limit: 5 },
      boards({ [JOBICY_URLS[0] as string]: [jobicy()] }),
      now,
    );

    assert.deepEqual(emptyBoard, []);
    assert.deepEqual(noTitleMatch, []);
  });

  it("keeps a listing when compensation is missing", async () => {
    const listings = await searchJobs(
      { limit: 5 },
      boards({
        [JOBICY_URLS[0] as string]: [jobicy({ id: "no-pay", salaryMin: null, salaryMax: null })],
      }),
      now,
    );

    assert.equal(listings.length, 1);
    assert.equal(listings[0]?.key, "jobicy:no-pay");
    assert.equal(listings[0]?.reportedPay, undefined);
  });

  it("reports an upstream failure instead of an empty list", async () => {
    const secret = "upstream-body-token";
    await assert.rejects(
      searchJobs({ limit: 5 }, async () => new Response(secret, { status: 429 }), now),
      (error: unknown) => {
        assert.ok(error instanceof JobSearchError);
        assert.equal(error.status, 429);
        assert.equal(error.message, "Jobicy request failed with status 429.");
        assert.equal(error.message.includes(secret), false);
        return true;
      },
    );
  });
});

describe("saveJob", () => {
  const directory = mkdtempSync(join(tmpdir(), "career-radar-db-"));
  const databasePath = join(directory, "recommendations.sqlite");

  after(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps two same-title roles after saving each one twice", () => {
    const platform = {
      source: "jobicy",
      key: "jobicy:product-engineer-platform",
      company: "Northwind",
      title: "Product Engineer",
      postingUrl: "https://jobs.example/northwind/product-engineer-platform",
    };
    const growth = {
      source: "remotive",
      key: "remotive:product-engineer-growth",
      company: "Northwind",
      title: "Product Engineer",
      postingUrl: "https://jobs.example/northwind/product-engineer-growth",
    };

    const firstSave = saveJob(
      {
        listing: platform,
        fit: "Built a scheduling app in TypeScript",
        gaps: "The posting does not list a salary",
      },
      databasePath,
    );
    saveJob(
      {
        listing: growth,
        fit: "Shipped API automation in Python",
        gaps: "Location eligibility is unknown",
      },
      databasePath,
    );
    const secondSave = saveJob(
      {
        listing: platform,
        fit: "This later assessment should not replace the first",
        gaps: "Different gaps",
      },
      databasePath,
    );

    const db = new DatabaseSync(databasePath);
    const rows = db
      .prepare("SELECT job_key, title, fit FROM recommendations ORDER BY id")
      .all() as Array<{ job_key: string; title: string; fit: string }>;
    db.close();

    assert.deepEqual(firstSave, { id: 1, status: "saved" });
    assert.deepEqual(secondSave, { id: 1, status: "already_saved" });
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.title, "Product Engineer");
    assert.equal(rows[1]?.title, "Product Engineer");
    assert.equal(rows[0]?.job_key, platform.key);
    assert.equal(rows[1]?.job_key, growth.key);
    assert.equal(rows[0]?.fit, "Built a scheduling app in TypeScript");
  });

  it("lists current-board recommendations and leaves older sources out", () => {
    const listedPath = join(directory, "listed.sqlite");
    saveJob(
      {
        listing: {
          source: "jobicy",
          key: "jobicy:listed-role",
          company: "Northwind",
          title: "Product Engineer",
          postingUrl: "https://jobs.example/listed-role",
          reportedPay: { summary: "USD 180k–220k / yr", components: [] },
        },
        fit: "Built a scheduling app in TypeScript",
        gaps: "The posting does not list a salary",
      },
      listedPath,
    );
    saveJob(
      {
        listing: {
          source: "ashby",
          key: "ashby:older-role",
          company: "Ashby",
          title: "Product Engineer",
          postingUrl: "https://jobs.example/ashby/older-role",
        },
        fit: "Earlier board",
        gaps: "Not part of the current shortlist",
      },
      listedPath,
    );

    const listed = listRecommendations(listedPath);
    assert.deepEqual(
      listed.map((item) => item.jobKey),
      ["jobicy:listed-role"],
    );
    assert.equal(listed[0]?.fit, "Built a scheduling app in TypeScript");
    assert.equal(listed[0]?.reportedPay, "USD 180k–220k / yr");
  });
});
