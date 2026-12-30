import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../dist/db.js";
import { loadDiscoveryConfig } from "../dist/discoveryConfig.js";
import { runHnDiscovery } from "../dist/hnDiscovery.js";
import { parseHnComment } from "../dist/hnParse.js";
import { locationEligibility, normalizeJobFields, workplacePreference } from "../dist/normalizeJob.js";
import { listJobs, persistRetrievedJob, renormalizeStoredJobs } from "../dist/persistJobs.js";
import { isRelevantEngineeringJob } from "../dist/roleRelevance.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const sample = JSON.parse(readFileSync(join(fixtures, "hn.whoishiring.example.json"), "utf8")) as {
  thread: Record<string, unknown>;
  freelancer: Record<string, unknown>;
  comments: Record<string, Record<string, unknown>>;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("eligibility and relevance fixes", () => {
  it("prefers explicit Remote U.S. location over incidental country mentions", () => {
    const fields = normalizeJobFields({
      title: "Forward Deployed Engineer",
      location: "Remote, U.S.",
      workplaceType: "remote",
      employmentType: "full-time",
      description: "Vultr is trusted by customers across 185 countries for global cloud infrastructure.",
    });
    assert.equal(fields.locationEligibility, "meets");
  });

  it("marks confirmed hybrid roles outside DC as ineligible", () => {
    assert.equal(locationEligibility("Hybrid, Menlo Park, California, U.S.", "hybrid"), "does_not_meet");
    assert.equal(locationEligibility("Hybrid, Herndon, Virginia, U.S.", "hybrid"), "meets");
  });

  it("treats explicit REMOTE (US) locations as eligible", () => {
    assert.equal(locationEligibility("REMOTE (US)", "remote"), "meets");
    assert.equal(locationEligibility("REMOTE (US only)", "remote"), "meets");
  });

  it("keeps Washington, DC metro on-site roles eligible and ranks them below remote", () => {
    const onsite = normalizeJobFields({
      title: "Forward Deployed Engineer",
      location: "Washington D.C. or Boston",
      workplaceType: "remote",
      description: "Location: Boston, NYC, Washington DC (On-Site). This is a fully on-site position.",
    });
    assert.equal(onsite.remoteEligibility, "onsite");
    assert.equal(onsite.locationEligibility, "meets");
    const remote = workplacePreference("Remote, US", "remote");
    const dcOnsite = workplacePreference(onsite.location, onsite.remoteEligibility);
    const dcHybrid = workplacePreference("Washington, District of Columbia, United States", "hybrid");
    assert.equal(dcOnsite.preference, "acceptable");
    assert.equal(dcHybrid.preference, "acceptable");
    assert.equal(remote.rank > dcHybrid.rank && dcHybrid.rank > dcOnsite.rank, true);
  });

  it("keeps remote roles with customer-site travel remote", () => {
    const fields = normalizeJobFields({
      title: "Forward Deployed Software Engineer",
      location: "Washington, District of Columbia, United States",
      workplaceType: "remote",
      description: "Be embedded onsite at customer locations at least 50% of the time. Occasional customer travel is required.",
    });
    assert.equal(fields.remoteEligibility, "remote");
    assert.equal(fields.locationEligibility, "meets");
  });

  it("does not treat a Menlo Park hybrid role as eligible because the description mentions DC", () => {
    const fields = normalizeJobFields({
      title: "Senior Software Engineer, Agentic Apps",
      location: "Hybrid, Menlo Park, California, U.S.",
      workplaceType: "hybrid",
      description: "We also have customers in Washington, DC and 185 countries.",
    });
    assert.equal(fields.locationEligibility, "does_not_meet");
  });

  it("excludes mechanical, industrial, and other non-software engineering titles", () => {
    const titles = ["Forward Deployed Engineer", "Product Engineer"];
    assert.equal(isRelevantEngineeringJob({ title: "Mechanical Design Engineer (Contractor)" }, titles), false);
    assert.equal(isRelevantEngineeringJob({ title: "Remote Industrial Engineer (Manufacturing)" }, titles), false);
    assert.equal(isRelevantEngineeringJob({ title: "Remote Mechanical Engineer (Manufacturing)" }, titles), false);
    assert.equal(isRelevantEngineeringJob({ title: "Forward Deployed Engineer" }, titles), true);
    assert.equal(isRelevantEngineeringJob({ title: "Product Engineer" }, titles), true);
  });
});

describe("phase 2C Hacker News parsing", () => {
  it("extracts company, role, stage, size, contacts, and the original comment link", () => {
    const parsed = parseHnComment(sample.comments["1001"] as never, "hiring");
    assert.equal(parsed?.companyName, "Lumenstack");
    assert.equal(parsed?.title, "Founding Engineer");
    assert.equal(parsed?.companyStage, "seed");
    assert.equal(parsed?.companySize, "8");
    assert.equal(parsed?.founderContact, "founders@lumenstack.example");
    assert.match(parsed?.applicationUrl ?? "", /ashbyhq/);
  });

  it("treats freelancer seeking-work posts as non-jobs", () => {
    const parsed = parseHnComment(sample.comments["2002"] as never, "freelancer");
    assert.equal(parsed?.seekingWork, true);
  });
});

describe("phase 2C discovery", () => {
  it("stores relevant HN jobs, skips unrelated roles, and deduplicates against existing ATS URLs", async () => {
    const db = openDatabase(":memory:");
    try {
      persistRetrievedJob(
        db,
        {
          companyName: "Lumenstack",
          title: "Founding Engineer",
          description: "Existing ATS posting. ".repeat(20),
          location: "Remote, US",
          workplaceType: "remote",
          employmentType: "full-time",
          salaryMin: null,
          salaryMax: null,
          salaryCurrency: null,
          salaryInterval: null,
          salaryText: null,
          applicationUrl: "https://jobs.ashbyhq.com/lumenstack/founding",
          sourceUrl: "https://jobs.ashbyhq.com/lumenstack/founding",
          canonicalUrl: "https://jobs.ashbyhq.com/lumenstack/founding",
          provider: "ashby",
          boardId: "lumenstack",
          externalId: "founding",
          careersUrl: "https://jobs.ashbyhq.com/lumenstack",
          postingStatus: "open",
          retrievalError: null,
        },
        [],
      );

      const report = await runHnDiscovery(db, [], {
        resolveDns: false,
        verifyAts: false,
        config: loadDiscoveryConfig({ HACKER_NEWS_VERIFY_ATS: "false" }),
        fetchImpl: async (url: string) => {
          if (url.includes("/user/whoishiring.json")) {
            return jsonResponse({ id: "whoishiring", submitted: [50716607, 50716606] });
          }
          if (url.includes("/item/50716606.json")) return jsonResponse(sample.thread);
          if (url.includes("/item/50716607.json")) return jsonResponse(sample.freelancer);
          const id = url.match(/item\/(\d+)\.json/)?.[1];
          if (id && sample.comments[id]) return jsonResponse(sample.comments[id]);
          return jsonResponse(null, 404);
        },
      });

      assert.equal(report.hiringThreadId, 50716606);
      assert.equal(report.freelancerThreadId, 50716607);
      assert.equal(report.duplicateJobs >= 1, true);
      assert.equal(report.skippedSeekingWork, 1);
      const hnJobs = listJobs(db).filter((job) => job.provider === "hacker-news");
      assert.equal(hnJobs.some((job) => job.title === "Forward Deployed Engineer"), true);
      assert.equal(hnJobs.some((job) => /mechanical/i.test(job.title)), false);
      assert.equal(hnJobs.some((job) => job.employmentType === "contract"), true);
      assert.equal(hnJobs.every((job) => job.canonicalUrl.includes("news.ycombinator.com/item?id=")), true);
      assert.equal(hnJobs.every((job) => job.verificationStatus === "recently_posted"), true);
      const dc = hnJobs.find((job) => job.companyName === "Northwind");
      assert.equal(dc?.locationEligibility, "meets");
      renormalizeStoredJobs(db);
    } finally {
      db.close();
    }
  });
});
