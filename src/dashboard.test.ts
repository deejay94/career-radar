import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refreshDashboard, JOBICY_URLS } from "../dist/discoverJobs.js";
import { JobDashboard, type IncomingJob } from "../dist/jobDashboard.js";
import { matchTitleFamily } from "./titleFamilies.ts";

const now = new Date("2026-12-17T20:00:00.000Z");

function job(overrides: Partial<IncomingJob> = {}): IncomingJob {
  return {
    id: "1",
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

  it("leaves sales engineer unmatched", () => {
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

  it("reads the engineer, advocate, and devrel feeds", async () => {
    const seen: string[] = [];
    const fetcher = async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    };
    await refreshDashboard(new JobDashboard(":memory:"), fetcher, now);
    assert.deepEqual(seen, [...JOBICY_URLS]);
  });
});
