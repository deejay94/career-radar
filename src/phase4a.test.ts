import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDatabase } from "../dist/db.js";
import { listOpenJobs, persistRetrievedJob } from "../dist/persistJobs.js";
import { getApplicationState, setApplicationStatus } from "../dist/applicationState.js";
import { loadDashboardSnapshot } from "../dist/dashboardData.js";
import { evaluateJobs } from "../dist/jobMatch.js";
import type { LlmClient } from "../dist/llmClient.js";
import { PRD_CANDIDATE_PROFILE } from "../dist/matchingProfile.js";
import type { RetrievedJob } from "../dist/retrieveJob.js";

function persistSampleJob(
  db: ReturnType<typeof openDatabase>,
  companyName: string,
  title: string,
  description: string,
  externalId: string,
) {
  const url = `https://jobs.ashbyhq.com/${companyName.toLowerCase()}/${externalId}`;
  const job: RetrievedJob = {
    companyName,
    title,
    description,
    location: "Remote, United States",
    workplaceType: "remote",
    employmentType: "full-time",
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    salaryInterval: null,
    salaryText: null,
    applicationUrl: url,
    sourceUrl: url,
    canonicalUrl: url,
    provider: "ashby",
    boardId: companyName.toLowerCase(),
    externalId,
    careersUrl: `https://jobs.ashbyhq.com/${companyName.toLowerCase()}`,
    postingStatus: "open",
    retrievalError: null,
  };
  persistRetrievedJob(db, job, []);
}

const evaluation = {
  candidateFit: {
    technicalSkills: 80,
    professionalExperience: 70,
    transferableSkills: 75,
    industryExperience: 40,
    excerpts: ["TypeScript and React are required."],
  },
  fdeAlignment: {
    customerFacingEngineering: 90,
    integrationsDeployment: 85,
    handsOnAi: 80,
    productOwnership: 70,
    fullStackDevelopment: 80,
    productDiscoveryUx: 60,
    excerpts: ["Work directly with customers to deploy the product."],
  },
  productAlignment: {
    productOwnership: 88,
    fullStackDevelopment: 84,
    handsOnAi: 70,
    customerFacingEngineering: 72,
    integrationsDeployment: 68,
    productDiscoveryUx: 74,
    excerpts: ["Own product outcomes end to end."],
  },
  aiAlignment: {
    handsOnAi: 60,
    productionDeployment: 55,
    fullStackDevelopment: 80,
    ownership: 70,
    mentorshipLearning: 50,
    customerInteraction: 65,
    excerpts: ["TypeScript and React are required."],
  },
  matchingQualifications: [
    {
      claim: "TypeScript product engineering",
      evidence: [{ source: "profile", excerpt: "Full-stack product engineering with TypeScript, React, React Native, GraphQL, and Node.js" }],
    },
  ],
  qualificationGaps: [{ claim: "Go is not documented", kind: "missing_information", evidence: [] }],
  transferableSkills: [
    {
      claim: "Customer collaboration",
      evidence: [{ source: "profile", excerpt: "Product ownership, customer collaboration, consulting, and technical education" }],
    },
  ],
  careerBenefits: [
    {
      claim: "Customer-facing deployment work",
      evidence: [{ source: "job", excerpt: "Work directly with customers to deploy the product." }],
    },
  ],
  reasonsToApply: [
    {
      claim: "The role combines customer deployment and product ownership.",
      evidence: [{ source: "job", excerpt: "Work directly with customers to deploy the product." }],
    },
  ],
  concerns: [],
  eligibilityFlags: [],
  confidence: "high",
  unknowns: [],
};

describe("phase 4A dashboard", () => {
  it("creates application, target, and outreach tables without changing job records", () => {
    const db = openDatabase(":memory:");
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
      for (const name of [
        "application_state",
        "target_startups",
        "company_outreach",
        "outreach_contacts",
        "outreach_interactions",
      ]) {
        assert.equal(tables.includes(name), true);
      }
    } finally {
      db.close();
    }
  });

  it("shows the same evaluated job on multiple tabs and keeps shared application status", async () => {
    const db = openDatabase(":memory:");
    try {
      persistSampleJob(
        db,
        "Lumenstack",
        "Forward Deployed Product Engineer",
        "Work directly with customers to deploy the product. Own product outcomes end to end. TypeScript and React are required. Remote, United States. ".repeat(
          4,
        ),
        "role-1",
      );
      const client: LlmClient = {
        provider: "openai",
        model: "gpt-6-luna",
        async completeJson() {
          return {
            text: JSON.stringify(evaluation),
            usage: { promptTokens: 10, completionTokens: 10, estimatedCostUsd: 0.0001 },
          };
        },
      };
      await evaluateJobs(db, {
        client,
        jobs: listOpenJobs(db),
        profile: PRD_CANDIDATE_PROFILE,
        profileVersion: "prd-fixture",
      });

      const snapshotOptions = {
        model: "gpt-6-luna",
        profile: PRD_CANDIDATE_PROFILE,
        profileVersion: "prd-fixture",
      };
      const fde = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "fde" });
      const product = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "product" });
      assert.equal(fde.cards.length, 1);
      assert.equal(product.cards.length, 1);
      assert.equal(fde.cards[0]?.jobId, product.cards[0]?.jobId);
      assert.equal((fde.cards[0]?.fdeAlignment ?? 0) > (fde.cards[0]?.aiAlignment ?? 0), true);
      assert.equal((product.cards[0]?.productAlignment ?? 0) >= 75, true);

      const jobId = fde.cards[0]!.jobId;
      setApplicationStatus(db, jobId, "saved");
      const savedFde = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "fde" });
      const savedProduct = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "product" });
      assert.equal(savedFde.cards[0]?.applicationStatus, "saved");
      assert.equal(savedProduct.cards[0]?.applicationStatus, "saved");
      assert.equal(getApplicationState(db, jobId).status, "saved");

      setApplicationStatus(db, jobId, "applied");
      const applied = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "fde", view: "applied" });
      assert.equal(applied.cards.length, 1);
      assert.equal(applied.cards[0]?.applicationStatus, "applied");
    } finally {
      db.close();
    }
  });

  it("ranks each tab by that tab's alignment score", async () => {
    const db = openDatabase(":memory:");
    try {
      persistSampleJob(
        db,
        "Northwind",
        "Forward Deployed Engineer",
        "Work directly with customers to deploy the product. Own product outcomes end to end. TypeScript and React are required. Remote, United States. ".repeat(4),
        "fde",
      );
      persistSampleJob(
        db,
        "Southwind",
        "Product Engineer",
        "Own product outcomes end to end. TypeScript and React are required. Remote, United States. Work directly with customers to deploy the product. ".repeat(
          3,
        ),
        "product",
      );

      const client: LlmClient = {
        provider: "openai",
        model: "gpt-6-luna",
        async completeJson(request) {
          const productRole = request.user.includes("Southwind");
          const payload = structuredClone(evaluation);
          if (productRole) {
            payload.fdeAlignment.customerFacingEngineering = 60;
            payload.productAlignment.productOwnership = 95;
          } else {
            payload.fdeAlignment.customerFacingEngineering = 96;
            payload.productAlignment.productOwnership = 70;
          }
          return {
            text: JSON.stringify(payload),
            usage: { promptTokens: 10, completionTokens: 10, estimatedCostUsd: 0.0001 },
          };
        },
      };
      await evaluateJobs(db, {
        client,
        jobs: listOpenJobs(db),
        profile: PRD_CANDIDATE_PROFILE,
        profileVersion: "prd-fixture",
      });

      const snapshotOptions = {
        model: "gpt-6-luna",
        profile: PRD_CANDIDATE_PROFILE,
        profileVersion: "prd-fixture",
      };
      const fde = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "fde" });
      const product = loadDashboardSnapshot(db, { ...snapshotOptions, tab: "product" });
      assert.equal(fde.cards[0]?.companyName, "Northwind");
      assert.equal(product.cards[0]?.companyName, "Southwind");
    } finally {
      db.close();
    }
  });

  it("returns an empty tab state when no stored evaluations match", () => {
    const db = openDatabase(":memory:");
    try {
      const snapshot = loadDashboardSnapshot(db, {
        tab: "ai",
        model: "gpt-6-luna",
        profile: PRD_CANDIDATE_PROFILE,
        profileVersion: "prd-fixture",
      });
      assert.equal(snapshot.cards.length, 0);
      assert.equal(snapshot.counts.evaluated, 0);
    } finally {
      db.close();
    }
  });
});
