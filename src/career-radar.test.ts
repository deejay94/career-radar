import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { CandidateProfileError, getCandidateProfile } from "./getCandidateProfile.ts";
import { saveJob } from "./saveJob.ts";
import { JobSearchError, searchJobs } from "./searchJobs.ts";

const boardUrl = "https://api.ashbyhq.com/posting-api/job-board/Ashby?includeCompensation=true";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function posting(overrides: Record<string, unknown> = {}) {
  return {
    id: "listed-role",
    title: "Product Engineer",
    location: "United States",
    isListed: true,
    workplaceType: "Remote",
    descriptionPlain: "Build the product",
    jobUrl: "https://jobs.example/listed-role",
    ...overrides,
  };
}

describe("getCandidateProfile", () => {
  it("reads the fictional profile into roles, preferences, and evidence", () => {
    const profile = getCandidateProfile();

    assert.equal(profile.targetRoles[0], "Software Engineer");
    assert.equal(profile.preferences.minimumBasePay, 150000);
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
  it("returns listed title matches from a saved board response", async () => {
    let requested = "";
    const listings = await searchJobs({ titleTerms: ["Engineer"], limit: 10 }, async (url) => {
      requested = url;
      return jsonResponse({
        jobs: [
          posting({ id: "platform", title: "Product Engineer" }),
          posting({ id: "unlisted", title: "Product Engineer", isListed: false }),
          posting({ id: "support", title: "Support" }),
        ],
      });
    });

    assert.equal(requested, boardUrl);
    assert.deepEqual(
      listings.map((listing) => listing.key),
      ["ashby:platform"],
    );
  });

  it("returns an empty list when the saved board has no listed matches", async () => {
    const emptyBoard = await searchJobs({ limit: 5 }, async () => jsonResponse({ jobs: [] }));
    const noTitleMatch = await searchJobs({ titleTerms: ["Zebra"], limit: 5 }, async () => {
      return jsonResponse({ jobs: [posting({ title: "Product Engineer" })] });
    });

    assert.deepEqual(emptyBoard, []);
    assert.deepEqual(noTitleMatch, []);
  });

  it("keeps a listing when compensation is missing", async () => {
    const listings = await searchJobs({ limit: 5 }, async () => {
      return jsonResponse({
        jobs: [posting({ id: "no-pay", compensation: null })],
      });
    });

    assert.equal(listings.length, 1);
    assert.equal(listings[0]?.key, "ashby:no-pay");
    assert.equal(listings[0]?.reportedPay, undefined);
  });

  it("reports an upstream failure instead of an empty list", async () => {
    const secret = "upstream-body-token";
    await assert.rejects(
      searchJobs({ limit: 5 }, async () => new Response(secret, { status: 429 })),
      (error: unknown) => {
        assert.ok(error instanceof JobSearchError);
        assert.equal(error.status, 429);
        assert.equal(error.message, "Job board request failed with status 429.");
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
      source: "ashby" as const,
      key: "ashby:product-engineer-platform",
      company: "Northwind",
      title: "Product Engineer",
      postingUrl: "https://jobs.example/northwind/product-engineer-platform",
    };
    const growth = {
      source: "ashby" as const,
      key: "ashby:product-engineer-growth",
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
});
