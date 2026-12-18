import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refreshDashboard, JOBICY_URLS, REMOTIVE_URL, parseRemotiveSalary } from "../dist/discoverJobs.js";
import { JobDashboard, formatReportedPay, type IncomingJob } from "../dist/jobDashboard.js";
import { matchTitleFamily } from "./titleFamilies.ts";

const now = new Date("2026-12-17T20:00:00.000Z");

function job(overrides: Partial<IncomingJob> = {}): IncomingJob {
  return {
    id: "1",
    source: "jobicy",
    title: "Senior Software Engineer",
    company: "Northwind",
    url: "https://jobs.example/1",
    location: "United States",
    postedAt: "2026-12-17T12:00:00.000Z",
    excerpt: "TypeScript and React",
    ...overrides,
  };
}

describe("title families", () => {
  it("treats technical evangelist as developer advocate", () => {
    assert.equal(matchTitleFamily("Technical Evangelist, Platform"), "Developer Advocate");
  });

  it("treats developer relations and cloud advocate as developer advocate", () => {
    assert.equal(matchTitleFamily("Developer Relations Engineer"), "Developer Advocate");
    assert.equal(matchTitleFamily("Cloud Advocate"), "Developer Advocate");
    assert.equal(matchTitleFamily("Technology Evangelist"), "Developer Advocate");
  });

  it("treats field and customer titles as forward deployed engineer", () => {
    assert.equal(matchTitleFamily("Forward Deployed Software Engineer"), "Forward Deployed Engineer");
    assert.equal(matchTitleFamily("Field Software Engineer"), "Forward Deployed Engineer");
    assert.equal(matchTitleFamily("Customer Engineer"), "Forward Deployed Engineer");
    assert.equal(matchTitleFamily("Deployment Strategist"), "Forward Deployed Engineer");
  });

  it("matches technical sales engineer and leaves sales engineer unmatched", () => {
    assert.equal(matchTitleFamily("Senior Technical Sales Engineer"), "Technical Sales Engineer");
    assert.equal(matchTitleFamily("Senior Sales Engineer"), null);
  });
});

describe("job dashboard", () => {
  it("keeps one row, the original added date, and the applied mark", () => {
    const dashboard = new JobDashboard(":memory:");
    const first = dashboard.addRecent([job()], ["TypeScript", "React"], "United States", now);
    assert.equal(dashboard.list()[0]?.evidence, "Mentions TypeScript, React from the sample profile.");
    const second = dashboard.addRecent(
      [job({ excerpt: "Updated" })],
      ["TypeScript"],
      "United States",
      new Date("2026-12-17T18:00:00.000Z"),
    );

    assert.deepEqual(first, { added: 1, alreadyTracked: 0 });
    assert.deepEqual(second, { added: 0, alreadyTracked: 1 });

    const [saved] = dashboard.list();
    assert.equal(saved?.addedAt, now.toISOString());
    assert.equal(saved?.appliedAt, null);
    assert.equal(saved?.evidence, "No TypeScript, React, or Python mention in the title or excerpt.");

    const applied = dashboard.setApplied(saved!.id, true, now);
    assert.equal(applied?.appliedAt, now.toISOString());
    assert.equal(dashboard.list(undefined, "applied").length, 1);
    assert.equal(dashboard.list(undefined, "waiting").length, 0);
    assert.equal(dashboard.list("2026-12-17").length, 1);
    assert.equal(dashboard.list("2026-12-18").length, 0);

    dashboard.addRecent([job()], ["TypeScript"], "United States", new Date("2026-12-17T22:00:00.000Z"));
    assert.equal(dashboard.list(undefined, "applied")[0]?.appliedAt, now.toISOString());
  });

  it("keeps roles from the last 48 hours and skips older ones", () => {
    const dashboard = new JobDashboard(":memory:");
    const result = dashboard.addRecent(
      [
        job({ id: "recent", postedAt: "2026-12-16T03:00:00.000Z", title: "Developer Advocate" }),
        job({ id: "old", postedAt: "2026-12-15T12:00:00.000Z", title: "Product Engineer" }),
      ],
      [],
      "United States",
      now,
    );
    assert.deepEqual(result, { added: 1, alreadyTracked: 0 });
    assert.equal(dashboard.list()[0]?.titleFamily, "Developer Advocate");
  });

  it("filters by role and keeps a deleted role hidden after another refresh", () => {
    const dashboard = new JobDashboard(":memory:");
    dashboard.addRecent(
      [
        job({ id: "se", title: "Senior Software Engineer" }),
        job({ id: "pe", title: "Product Engineer" }),
      ],
      [],
      "United States",
      now,
    );

    assert.equal(dashboard.list(undefined, "all", "Product Engineer").length, 1);
    assert.equal(dashboard.list(undefined, "all", "Developer Advocate").length, 0);

    const product = dashboard.list(undefined, "all", "Product Engineer")[0];
    assert.equal(dashboard.remove(product!.id, now), true);
    assert.equal(dashboard.list().length, 1);

    const again = dashboard.addRecent(
      [job({ id: "pe", title: "Product Engineer" })],
      [],
      "United States",
      new Date("2026-12-17T21:00:00.000Z"),
    );
    assert.deepEqual(again, { added: 0, alreadyTracked: 0 });
    assert.equal(
      dashboard.list().some((item) => item.titleFamily === "Product Engineer"),
      false,
    );
  });

  it("keeps remote, Washington DC, and United States roles, and records the listed salary", () => {
    const dashboard = new JobDashboard(":memory:");
    const result = dashboard.addRecent(
      [
        job({ id: "brazil", title: "Product Engineer", location: "Brazil", salaryMin: 115000, salaryMax: 185000, salaryCurrency: "USD", salaryPeriod: "yearly" }),
        job({ id: "poland", title: "Senior Software Engineer (Poland, Remote, B2B)", location: "Poland" }),
        job({ id: "intern", title: "Software Engineering Internship", location: "USA" }),
        job({ id: "designer", title: "Forward Deployed Product Designer", location: "USA" }),
        job({ id: "singapore", title: "Software Engineer, Remote", location: "Singapore" }),
        job({ id: "dc", title: "Software Engineer", location: "Washington, DC" }),
        job({ id: "usa", title: "Staff Software Engineer", location: "USA", salaryMin: 180000, salaryMax: 220000, salaryCurrency: "USD", salaryPeriod: "yearly" }),
      ],
      [],
      "United States",
      now,
      150000,
    );

    assert.deepEqual(result, { added: 2, alreadyTracked: 0 });
    const titles = dashboard.list().map((item) => item.location);
    assert.deepEqual(titles.sort(), ["USA", "Washington, DC"]);
    const usa = dashboard.list().find((item) => item.location === "USA");
    assert.equal(usa?.reportedPay, "USD 180k–220k / yr");
    assert.equal(usa?.gap.includes("not on the listing"), false);
    assert.equal(
      formatReportedPay(
        job({ salaryMin: 115000, salaryMax: 185000, salaryCurrency: "USD", salaryPeriod: "yearly" }),
      ),
      "USD 115k–185k / yr",
    );
    const below = new JobDashboard(":memory:");
    below.addRecent(
      [job({ location: "United States", salaryMin: 80000, salaryMax: 90000, salaryCurrency: "USD", salaryPeriod: "yearly" })],
      [],
      "United States",
      now,
      150000,
    );
    assert.equal(below.list()[0]?.gap, "Reported pay is below the 150000 minimum.");
  });

  it("clears applied and deleted marks on reset", () => {
    const dashboard = new JobDashboard(":memory:");
    dashboard.addRecent([job()], [], "United States", now);
    const saved = dashboard.list()[0];
    dashboard.setApplied(saved!.id, true, now);
    dashboard.remove(saved!.id, now);
    assert.equal(dashboard.list().length, 0);

    dashboard.resetReviewState();
    assert.equal(dashboard.list().length, 1);
    assert.equal(dashboard.list()[0]?.appliedAt, null);
  });

  it("reads the engineer, advocate, devrel, and Remotive feeds", async () => {
    const seen: string[] = [];
    const fetcher = async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    };
    await refreshDashboard(new JobDashboard(":memory:"), fetcher, now);
    assert.deepEqual(seen, [...JOBICY_URLS, REMOTIVE_URL]);
  });

  it("reads a Remotive salary range", () => {
    assert.deepEqual(parseRemotiveSalary("$170k - $200k"), {
      min: 170000,
      max: 200000,
      currency: "USD",
      period: "yearly",
    });
    assert.deepEqual(parseRemotiveSalary("$14 - $20/hour"), {
      min: 14,
      max: 20,
      currency: "USD",
      period: "hourly",
    });
  });
});
