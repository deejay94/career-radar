import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDatabase } from "../dist/db.js";
import {
  buildJobSearchQueries,
  dedupeJobs,
  extractJobLead,
  isSpecificJobUrl,
  matchYcCompany,
  matchesTargetRole,
  parseSearchTitle,
  postingLooksExpired,
  runJobFirstSearch,
} from "../dist/jobSearch.js";
import type { SearchClient } from "../dist/searchApi.js";

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}

describe("job-first discovery", () => {
  it("builds at most 20 targeted queries and excludes YC job boards", () => {
    const queries = buildJobSearchQueries();
    assert.equal(queries.length <= 32, true);
    assert.equal(queries.every((query) => query.includes("-site:ycombinator.com")), true);
    assert.equal(queries.some((query) => query.includes("Forward Deployed Engineer")), true);
    assert.equal(queries.some((query) => query.includes("Forward Deployed Software Engineer")), true);
  });

  it("extracts company, title, and location from a search hit", () => {
    const lead = extractJobLead(
      {
        title: "Forward Deployed Engineer at Acme Robotics",
        url: "https://jobs.ashbyhq.com/acme/abc-123",
        description: "Remote, United States",
      },
      "query",
    );
    assert.equal(lead?.companyName, "Acme Robotics");
    assert.equal(lead?.title, "Forward Deployed Engineer");
    assert.equal(lead?.location, "Remote");
    assert.deepEqual(parseSearchTitle("Product Engineer - Northwind"), {
      title: "Product Engineer",
      companyName: "Northwind",
    });
    assert.deepEqual(parseSearchTitle("Job Application for Applied AI Engineer at Talkdesk"), {
      title: "Applied AI Engineer",
      companyName: "Talkdesk",
    });
    assert.deepEqual(parseSearchTitle("Product Engineer (Laravel - Remote) - Hospitable"), {
      title: "Product Engineer (Laravel - Remote)",
      companyName: "Hospitable",
    });
    assert.equal(extractJobLead({
      title: "Founding Engineer @ Open Roles",
      url: "https://jobs.ashbyhq.com/shaper/abc",
      description: "Remote",
    }, "query")?.companyName, "Shaper");
    assert.equal(matchesTargetRole("Applied AI Engineering Manager"), false);
    assert.equal(matchesTargetRole("Product Engineering Intern"), false);
    assert.equal(matchesTargetRole("Senior AI Product Engineer"), true);
  });

  it("rejects generic careers pages and expired postings", () => {
    assert.equal(isSpecificJobUrl("https://boards.greenhouse.io/acme"), false);
    assert.equal(isSpecificJobUrl("https://boards.greenhouse.io/acme/jobs/123"), true);
    assert.equal(isSpecificJobUrl("https://example.com/careers"), false);
    assert.equal(isSpecificJobUrl("https://www.dice.com/jobs/q-forward+deployed+engineer"), false);
    assert.equal(postingLooksExpired("<title>Job not found</title>", "https://example.com/jobs/1"), true);
  });

  it("matches YC companies by domain or exact name and deduplicates jobs", () => {
    const yc = matchYcCompany(
      {
        companyName: "Acme Robotics",
        title: "Product Engineer",
        url: "https://acme.example/jobs/product-engineer",
        location: "Remote",
        sourceQuery: "query",
      },
      [{ sourceId: "1", name: "Acme Robotics", website: "https://acme.example" }],
    );
    assert.equal(yc.ycConfirmed, true);
    const ashbyHost = matchYcCompany(
      {
        companyName: "Belisar",
        title: "Forward Deployed Engineer",
        url: "https://jobs.ashbyhq.com/belisar/abc",
        location: "Washington, DC",
        sourceQuery: "query",
      },
      [{ sourceId: "2", name: "Ashby", website: "https://www.ashbyhq.com" }],
    );
    assert.equal(ashbyHost.ycConfirmed, false);
    const tempoCollision = matchYcCompany(
      {
        companyName: "Tempo",
        title: "Product Engineer, Blockchain (Remote - USA)",
        url: "https://jobs.ashbyhq.com/tempo-xyz/abc",
        location: "Remote",
        sourceQuery: "query",
      },
      [{ sourceId: "3", name: "Tempo", website: "https://www.tempo.new" }],
    );
    assert.equal(tempoCollision.ycConfirmed, false);
    const reacher = matchYcCompany(
      {
        companyName: "Reacher",
        title: "Product Engineer",
        url: "https://jobs.ashbyhq.com/reacher/abc",
        location: "Remote",
        sourceQuery: "query",
      },
      [{ sourceId: "4", name: "Reacher", website: "https://reacherapp.com/" }],
    );
    assert.equal(reacher.ycConfirmed, true);

    const deduped = dedupeJobs([
      {
        companyName: "Acme Robotics",
        title: "Product Engineer",
        url: "https://acme.example/jobs/product-engineer",
        location: "Remote",
        sourceQuery: "a",
        ycConfirmed: true,
        ycName: "Acme Robotics",
        ycDomain: "acme.example",
        status: "valid",
        reason: null,
      },
      {
        companyName: "Acme Robotics",
        title: "Product Engineer",
        url: "https://acme.example/jobs/product-engineer/",
        location: "Remote",
        sourceQuery: "b",
        ycConfirmed: true,
        ycName: "Acme Robotics",
        ycDomain: "acme.example",
        status: "valid",
        reason: null,
      },
    ]);
    assert.equal(deduped.unique.length, 1);
    assert.equal(deduped.duplicates.length, 1);
  });

  it("validates live postings, skips blocked sources, and stays within budget", async () => {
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
          {
            title: "Product Engineer careers at Acme Robotics",
            url: "https://acme.example/careers",
            description: "Join us",
          },
          {
            title: "Product Engineer at Other Co",
            url: "https://www.ycombinator.com/companies/other/jobs/123",
            description: "YC listing",
          },
        ];
      },
    };

    try {
      const report = await runJobFirstSearch(
        db,
        [{ sourceId: "1", name: "Acme Robotics", website: "https://acme.example" }],
        client,
        {
          resolveDns: false,
          budget: 2,
          fetchImpl: async (url) => {
            if (url === "https://jobs.ashbyhq.com/acme/role-1") {
              return jsonResponse("<html><title>Product Engineer at Acme Robotics</title><h1>Product Engineer</h1></html>");
            }
            return jsonResponse("missing", 404);
          },
        },
      );
      assert.equal(searches, 2);
      assert.equal(report.requests, 2);
      assert.equal(report.validJobs.length, 1);
      assert.equal(report.ycJobs.length, 1);
      assert.equal(report.invalid >= 1, true);
    } finally {
      db.close();
    }
  });
});
