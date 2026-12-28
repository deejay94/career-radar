import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../dist/db.js";
import { loadDiscoveryConfig } from "../dist/discoveryConfig.js";
import { listJobs } from "../dist/persistJobs.js";
import {
  isRelevantEngineeringJob,
  parseJobsPage,
  preserveStartupJobsDescription,
  startupJobToRetrieved,
} from "../dist/startupJobs.js";
import { deleteStaleStartupJobs, runStartupJobsDiscovery } from "../dist/startupJobsDiscovery.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const samplePage = readFileSync(join(fixtures, "startup-jobs.jobs.example.json"), "utf8");

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

describe("phase 2B configuration", () => {
  it("keeps Startup.jobs enabled by default and Brave Search supplemental", () => {
    const config = loadDiscoveryConfig({});
    assert.equal(config.startupJobsEnabled, true);
    assert.equal(config.startupJobsRequestBudget, 40);
    assert.equal(config.braveSearchSupplemental, false);
    assert.equal(config.wellfoundEnabled, false);
    assert.equal(config.companyFirstEnabled, false);
  });
});

describe("phase 2B Startup.jobs parsing", () => {
  it("maps official API jobs onto Startup.jobs application links and preserves attribution", () => {
    const page = parseJobsPage(samplePage);
    const retrieved = startupJobToRetrieved(page.data[0]!);
    assert.equal(retrieved.provider, "startup-jobs");
    assert.equal(retrieved.applicationUrl, "https://startup.jobs/forward-deployed-engineer-lumenstack-9001");
    assert.equal(retrieved.canonicalUrl, retrieved.applicationUrl);
    assert.equal(retrieved.companyWebsite, "https://lumenstack.example/");
    assert.equal(retrieved.companyStage, null);
    assert.match(retrieved.description ?? "", /originally posted on Startup Jobs/);
    assert.match(retrieved.attribution ?? "", /Startup Jobs/);
    assert.equal(retrieved.employmentType, "full-time");
    assert.equal(retrieved.workplaceType, "remote");
  });

  it("rejects malformed API payloads", () => {
    assert.throws(() => parseJobsPage("{"), /not valid JSON|malformed/);
    assert.throws(() => parseJobsPage(JSON.stringify({ data: [{ title: "Missing company" }] })), /malformed/);
  });

  it("keeps contractor and DC hybrid jobs relevant and skips unrelated sales roles", () => {
    const page = parseJobsPage(samplePage);
    const titles = ["Forward Deployed Engineer", "Product Engineer"];
    assert.equal(isRelevantEngineeringJob(page.data[0]!, titles), true);
    assert.equal(isRelevantEngineeringJob(page.data[1]!, titles), true);
    assert.equal(isRelevantEngineeringJob(page.data[2]!, titles), false);
    const preserved = preserveStartupJobsDescription(page.data[1]!.description_html ?? "");
    assert.match(preserved.attribution ?? "", /Startup Jobs/);
  });
});

describe("phase 2B discovery", () => {
  it("persists relevant Startup.jobs listings, deduplicates, and leaves company stage unknown", async () => {
    const db = openDatabase(":memory:");
    const requested: string[] = [];
    try {
      const first = await runStartupJobsDiscovery(db, [], {
        apiKey: "sj_test",
        resolveDns: false,
        refreshKnownJobs: false,
        config: loadDiscoveryConfig({ STARTUP_JOBS_REQUEST_BUDGET: "8" }),
        fetchImpl: async (url: string) => {
          requested.push(url);
          if (url.includes("/v1/roles")) {
            return jsonResponse(JSON.stringify({ data: [{ title: "Software Engineer", slug: "software-engineer" }] }));
          }
          return jsonResponse(samplePage);
        },
      });
      assert.equal(first.newJobs, 2);
      assert.equal(first.skippedIrrelevant >= 1, true);
      assert.equal(first.estimatedCostUsd, 0);
      assert.equal(requested.some((url) => url.includes("api.startup.jobs/v1/jobs")), true);
      const jobs = listJobs(db);
      assert.equal(jobs.length, 2);
      assert.equal(jobs.every((job) => job.applicationUrl.startsWith("https://startup.jobs/")), true);
      assert.equal(jobs.every((job) => job.companyStage == null), true);
      assert.equal(jobs.some((job) => job.employmentType === "contract"), true);
      assert.equal(jobs.some((job) => job.locationEligibility === "meets"), true);

      const second = await runStartupJobsDiscovery(db, [], {
        apiKey: "sj_test",
        resolveDns: false,
        refreshKnownJobs: false,
        config: loadDiscoveryConfig({ STARTUP_JOBS_REQUEST_BUDGET: "8" }),
        fetchImpl: async (url: string) => {
          if (url.includes("/v1/roles")) {
            return jsonResponse(JSON.stringify({ data: [] }));
          }
          return jsonResponse(samplePage);
        },
      });
      assert.equal(second.newJobs, 0);
      assert.equal(listJobs(db).length, 2);
    } finally {
      db.close();
    }
  });

  it("does not close a Startup.jobs listing when refresh fails, and closes it after a reliable 404", async () => {
    const db = openDatabase(":memory:");
    try {
      await runStartupJobsDiscovery(db, [], {
        apiKey: "sj_test",
        resolveDns: false,
        refreshKnownJobs: false,
        config: loadDiscoveryConfig({ STARTUP_JOBS_REQUEST_BUDGET: "4" }),
        fetchImpl: async (url: string) => {
          if (url.includes("/v1/roles")) {
            return jsonResponse(JSON.stringify({ data: [] }));
          }
          return jsonResponse(samplePage);
        },
      });
      assert.equal(listJobs(db)[0]?.postingStatus, "open");

      const failed = await runStartupJobsDiscovery(db, [], {
        apiKey: "sj_test",
        resolveDns: false,
        config: loadDiscoveryConfig({ STARTUP_JOBS_REQUEST_BUDGET: "12" }),
        fetchImpl: async (url: string) => {
          if (url.includes("/v1/jobs/")) {
            throw new Error("network down");
          }
          if (url.includes("/v1/roles")) {
            return jsonResponse(JSON.stringify({ data: [] }));
          }
          return jsonResponse(JSON.stringify({ data: [], has_more: false, next_cursor: null }));
        },
      });
      assert.equal(failed.closedJobs, 0);
      assert.equal(listJobs(db).every((job) => job.postingStatus === "open"), true);

      const closed = await runStartupJobsDiscovery(db, [], {
        apiKey: "sj_test",
        resolveDns: false,
        config: loadDiscoveryConfig({ STARTUP_JOBS_REQUEST_BUDGET: "12" }),
        fetchImpl: async (url: string) => {
          if (url.includes("/v1/jobs/")) {
            return jsonResponse(JSON.stringify({ error: "not found" }), 404);
          }
          if (url.includes("/v1/roles")) {
            return jsonResponse(JSON.stringify({ data: [] }));
          }
          return jsonResponse(JSON.stringify({ data: [], has_more: false, next_cursor: null }));
        },
      });
      assert.equal(closed.closedJobs >= 1, true);
      assert.equal(listJobs(db).every((job) => job.postingStatus === "closed"), true);
    } finally {
      db.close();
    }
  });

  it("deletes Startup.jobs listings that were not refreshed within seven days", async () => {
    const db = openDatabase(":memory:");
    try {
      await runStartupJobsDiscovery(db, [], {
        apiKey: "sj_test",
        resolveDns: false,
        refreshKnownJobs: false,
        now: new Date("2026-12-01T00:00:00.000Z"),
        config: loadDiscoveryConfig({ STARTUP_JOBS_REQUEST_BUDGET: "4" }),
        fetchImpl: async (url: string) => {
          if (url.includes("/v1/roles")) {
            return jsonResponse(JSON.stringify({ data: [] }));
          }
          return jsonResponse(samplePage);
        },
      });
      assert.equal(listJobs(db).length, 2);
      const deleted = deleteStaleStartupJobs(db, new Date("2026-12-09T00:00:00.000Z"));
      assert.equal(deleted, 2);
      assert.equal(listJobs(db).length, 0);
    } finally {
      db.close();
    }
  });

  it("requires a Startup.jobs API key", async () => {
    const db = openDatabase(":memory:");
    try {
      await assert.rejects(
        () => runStartupJobsDiscovery(db, [], { apiKey: null }),
        /API key is not configured/,
      );
    } finally {
      db.close();
    }
  });
});
