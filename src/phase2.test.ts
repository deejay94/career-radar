import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fetchAshbyBoard } from "../dist/ashbyJobs.js";
import { openDatabase } from "../dist/db.js";
import { loadDiscoveryConfig } from "../dist/discoveryConfig.js";
import { runJobDiscovery } from "../dist/jobDiscovery.js";
import { buildJobSearchQueries } from "../dist/jobSearch.js";
import { hasCompleteDescription, normalizeJobFields } from "../dist/normalizeJob.js";
import { classifyYcAffiliation, listJobs, persistRetrievedJob } from "../dist/persistJobs.js";
import { extractJobPostingJsonLd, retrieveJobPosting } from "../dist/retrieveJob.js";
import type { SearchClient } from "../dist/searchApi.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

describe("phase 2 configuration", () => {
  it("keeps search criteria and budgets configurable", () => {
    const config = loadDiscoveryConfig({
      JOB_SEARCH_TITLES: "Forward Deployed Engineer, AI Engineer",
      JOB_SEARCH_BUDGET: "7",
      JOB_SEARCH_QUERY_LIMIT: "9",
      COMPANY_FIRST_ENABLED: "false",
    });
    assert.deepEqual(config.titles, ["Forward Deployed Engineer", "AI Engineer"]);
    assert.equal(config.searchBudget, 7);
    assert.equal(config.queryLimit, 9);
    assert.equal(config.companyFirstEnabled, false);
    assert.equal(buildJobSearchQueries(config).length <= 9, true);
  });
});

describe("phase 2 normalization", () => {
  it("normalizes employment, remote status, salary, and eligibility separately from posting validity", () => {
    const fields = normalizeJobFields({
      title: "Applied AI Engineer",
      description: "Full-time remote role in the United States. Pay range $160,000 – $190,000.",
      location: "Remote, United States",
      workplaceType: "Remote",
      employmentType: "FullTime",
    });
    assert.equal(fields.employmentType, "full-time");
    assert.equal(fields.remoteEligibility, "remote");
    assert.equal(fields.salary.min, 160000);
    assert.equal(fields.locationEligibility, "meets");
    assert.equal(fields.employmentEligibility, "meets");
    assert.equal(hasCompleteDescription("short"), false);
  });

  it("does not treat a UK internship as a location match", () => {
    const fields = normalizeJobFields({
      title: "AI Engineering Intern",
      description: "Hybrid internship in Cambridge, England, United Kingdom.",
      location: "Cambridge, England, United Kingdom",
      employmentType: "Intern",
    });
    assert.equal(fields.employmentType, "internship");
    assert.equal(fields.locationEligibility, "does_not_meet");
  });

  it("does not treat government contracts in a description as contract employment", () => {
    const fields = normalizeJobFields({
      title: "Product Engineer",
      description: "Our platform monitors government contracts in real time. Full-time remote role in the United States.",
      location: "Remote - U.S.",
      employmentType: "FullTime",
    });
    assert.equal(fields.employmentType, "full-time");
  });
});

describe("phase 2 retrieval", () => {
  it("retrieves Greenhouse, Lever, and Ashby descriptions from permitted feeds", async () => {
    const greenhouse = await retrieveJobPosting(
      {
        companyName: "Lumenstack",
        title: "Product Engineer",
        url: "https://job-boards.greenhouse.io/lumenstack/jobs/101",
      },
      {
        resolveDns: false,
        fetchImpl: async () =>
          jsonResponse(
            JSON.stringify({
              id: 101,
              title: "Product Engineer",
              absolute_url: "https://boards.greenhouse.io/lumenstack/jobs/101",
              location: { name: "Remote, United States" },
              content: "&lt;p&gt;Build TypeScript developer tools with customers and ship production features every week.&lt;/p&gt;",
            }),
          ),
      },
    );
    assert.equal(greenhouse.provider, "greenhouse");
    assert.equal(greenhouse.postingStatus, "open");
    assert.match(greenhouse.description ?? "", /TypeScript developer tools/);

    const lever = await retrieveJobPosting(
      {
        companyName: "Lumenstack",
        title: "Product Engineer",
        url: "https://jobs.lever.co/lumenstack/lv-201/apply",
      },
      {
        resolveDns: false,
        fetchImpl: async () => {
          const jobs = JSON.parse(readFileSync(join(fixtures, "lever.example.json"), "utf8")) as unknown[];
          return jsonResponse(JSON.stringify(jobs[0]));
        },
      },
    );
    assert.equal(lever.externalId, "lv-201");
    assert.equal(lever.description?.includes("TypeScript developer tools"), true);

    const ashbyJobs = await fetchAshbyBoard("lumenstack", {
      resolveDns: false,
      fetchImpl: async () => jsonResponse(readFileSync(join(fixtures, "ashby.example.json"), "utf8")),
    });
    assert.equal(ashbyJobs[0]?.salaryText, "$150K – $180K");
  });

  it("extracts JobPosting JSON-LD from a public careers page", () => {
    const posting = extractJobPostingJsonLd(`
      <script type="application/ld+json">
        {"@type":"JobPosting","title":"Forward Deployed Engineer","description":"Deploy systems with customers.","hiringOrganization":{"name":"Northwind"},"jobLocation":{"address":{"addressLocality":"Washington","addressRegion":"DC","addressCountry":"US"}},"employmentType":"FULL_TIME","url":"https://northwind.example/jobs/fde"}
      </script>
    `);
    assert.equal(posting?.companyName, "Northwind");
    assert.equal(posting?.title, "Forward Deployed Engineer");
  });
});

describe("phase 2 persistence", () => {
  it("deduplicates jobs, stores ATS boards, and classifies YC affiliation", () => {
    const db = openDatabase(":memory:");
    try {
      const ycCompanies = [{ sourceId: "9", name: "Reacher", website: "https://reacherapp.com/", ycBatch: "Summer 2025" }];
      const retrieved = {
        companyName: "Reacher",
        title: "Product Engineer",
        description: "We're backed by Y Combinator. ".repeat(20),
        location: "Remote",
        workplaceType: "Remote",
        employmentType: "FullTime",
        salaryMin: null,
        salaryMax: null,
        salaryCurrency: null,
        salaryInterval: null,
        salaryText: null,
        applicationUrl: "https://jobs.ashbyhq.com/reacher/abc",
        sourceUrl: "https://jobs.ashbyhq.com/reacher/abc",
        canonicalUrl: "https://jobs.ashbyhq.com/reacher/abc",
        provider: "ashby",
        boardId: "reacher",
        externalId: "abc",
        careersUrl: "https://jobs.ashbyhq.com/reacher",
        postingStatus: "open" as const,
        retrievalError: null,
      };
      const first = persistRetrievedJob(db, retrieved, ycCompanies);
      const second = persistRetrievedJob(db, retrieved, ycCompanies);
      assert.equal(first.created, true);
      assert.equal(second.created, false);
      assert.equal(listJobs(db).length, 1);
      assert.equal(first.job.ycAffiliation, "confirmed");
      const boards = db.prepare("SELECT board_id FROM career_sources WHERE board_id = ?").get("reacher") as
        | { board_id: string }
        | undefined;
      assert.equal(boards?.board_id, "reacher");

      const unconfirmed = classifyYcAffiliation(
        {
          companyName: "Stealth Co",
          url: "https://jobs.ashbyhq.com/stealth/1",
          description: "We are backed by Y Combinator.",
        },
        ycCompanies,
      );
      assert.equal(unconfirmed.affiliation, "unconfirmed");
    } finally {
      db.close();
    }
  });

  it("does not close a job when refresh fails, and closes it after a reliable 404", async () => {
    const db = openDatabase(":memory:");
    let searches = 0;
    const client: SearchClient = {
      provider: "brave",
      costPerRequestUsd: 0.005,
      async search() {
        searches += 1;
        return [
          {
            title: "Product Engineer at Acme Robotics",
            url: "https://jobs.ashbyhq.com/acme/role-1",
            description: "Remote",
          },
        ];
      },
    };

    try {
      const first = await runJobDiscovery(db, [], client, {
        resolveDns: false,
        refreshKnownJobs: false,
        config: loadDiscoveryConfig({ JOB_SEARCH_BUDGET: "1", JOB_SEARCH_QUERY_LIMIT: "1" }),
        fetchImpl: async (url: string) => {
          if (url.includes("posting-api/job-board/acme")) {
            return jsonResponse(
              JSON.stringify({
                jobs: [
                  {
                    id: "role-1",
                    title: "Product Engineer",
                    location: "Remote, United States",
                    workplaceType: "Remote",
                    employmentType: "FullTime",
                    descriptionPlain: "Build product features with customers and ship production software every week on a small team.",
                    jobUrl: "https://jobs.ashbyhq.com/acme/role-1",
                    applyUrl: "https://jobs.ashbyhq.com/acme/role-1",
                    isListed: true,
                  },
                ],
              }),
            );
          }
          return jsonResponse("missing", 404);
        },
      });
      assert.equal(searches, 1);
      assert.equal(first.newJobs, 1);
      assert.equal(listJobs(db)[0]?.postingStatus, "open");

      const failed = await runJobDiscovery(db, [], client, {
        resolveDns: false,
        fromCacheOnly: true,
        config: loadDiscoveryConfig({ JOB_SEARCH_QUERY_LIMIT: "1" }),
        fetchImpl: async () => {
          throw new Error("network down");
        },
      });
      assert.equal(failed.closedJobs, 0);
      assert.equal(listJobs(db)[0]?.postingStatus, "open");

      const closed = await runJobDiscovery(db, [], client, {
        resolveDns: false,
        fromCacheOnly: true,
        config: loadDiscoveryConfig({ JOB_SEARCH_QUERY_LIMIT: "1" }),
        fetchImpl: async () => jsonResponse(JSON.stringify({ jobs: [] })),
      });
      assert.equal(closed.closedJobs >= 1, true);
      assert.equal(listJobs(db)[0]?.postingStatus, "closed");
    } finally {
      db.close();
    }
  });
});
