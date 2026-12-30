import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyContacts, sanitizeStoredContacts } from "../dist/contacts.js";
import { officialCompanyWebsite, reconcileJobCompanies, resolveCanonicalCompany } from "../dist/companyIdentity.js";
import { runCompanyQualification } from "../dist/companyEnrich.js";
import { classifyQualification, extractCompanyIntelligence } from "../dist/companyQualify.js";
import { openDatabase } from "../dist/db.js";
import { parseHnPostText } from "../dist/hnParse.js";
import { persistRetrievedJob } from "../dist/persistJobs.js";
import type { SearchClient } from "../dist/searchApi.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const unstructured = JSON.parse(readFileSync(join(fixtures, "hn.unstructured.example.json"), "utf8")) as Record<string, string>;

function htmlResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

describe("phase 3A contact classification", () => {
  it("does not treat generic careers emails as founder contacts", () => {
    const classified = classifyContacts("The founder reviews applications. Email careers@affitor.example.");
    assert.equal(classified.hiringContact, "careers@affitor.example");
    assert.equal(classified.founderContact, null);
    const repaired = sanitizeStoredContacts(
      "The founder reviews applications. Email careers@affitor.example.",
      "careers@affitor.example",
      "careers@affitor.example",
    );
    assert.equal(repaired.founderContact, null);
    assert.equal(repaired.hiringContact, "careers@affitor.example");
  });

  it("keeps a founder email when the post identifies the founder", () => {
    const classified = classifyContacts("I'm Zach, founder. Email zach@zoo.example.");
    assert.equal(classified.founderContact, "zach@zoo.example");
  });

  it("does not treat customer Fortune 500 mentions or bare staffing words as company type", () => {
    const customers = extractCompanyIntelligence({
      name: "vCluster Labs",
      texts: [{ text: "vCluster Labs sells to Fortune 500 companies and is backed by a team of 40+ infrastructure engineers.", sourceUrl: "https://vcluster.example", confidence: "high" }],
    });
    assert.equal(customers.companyType === "enterprise", false);
    assert.equal(customers.employeeCount, 40);
    const staffingWord = extractCompanyIntelligence({
      name: "Genesys",
      texts: [{ text: "Genesys delivery governance includes staffing, capacity management, and professional services.", sourceUrl: "https://genesys.example", confidence: "high" }],
    });
    assert.equal(staffingWord.companyType === "staffing", false);
    const agencyWarning = extractCompanyIntelligence({
      name: "Anduril Industries",
      texts: [{ text: "Anduril is a defense technology company. If contacted by a recruiting agency for an Anduril role, verify the sender.", sourceUrl: "https://anduril.example", confidence: "high" }],
    });
    assert.equal(agencyWarning.companyType === "staffing", false);
  });

  it("does not treat comma-formatted thousands as a smaller headcount", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Grafana Labs",
      texts: [{ text: "Grafana Labs has approximately 1,800 employees as of 2026.", sourceUrl: "https://grafana.example", confidence: "medium" }],
    });
    assert.equal(intelligence.employeeCount, 1800);
    assert.equal(intelligence.qualification, "outside_target");
  });

  it("does not classify a founder from an email address or founding-level language alone", () => {
    const emailOnly = classifyContacts("Email dylan@joinpond.example about the Head of Engineering role.");
    assert.equal(emailOnly.founderContact, null);
    const foundingLevel = classifyContacts(
      "Pond AI is hiring a Head of Engineering (founding-level). Email dylan@joinpond.example.",
    );
    assert.equal(foundingLevel.founderContact, null);
    assert.equal(foundingLevel.hiringContact, "dylan@joinpond.example");
    const requirement = classifyContacts(
      "Have early-stage startup experience (founder, founding or early engineer). Email dylan@joinpond.example.",
    );
    assert.equal(requirement.founderContact, null);
  });
});

describe("phase 3A Hacker News parsing", () => {
  it("parses unstructured hiring posts without using the whole body as the company name", () => {
    const thinkwell = parseHnPostText(unstructured.thinkwell ?? "", { threadKind: "hiring", commentId: 1 });
    assert.equal(thinkwell?.companyName, "Thinkwell");
    assert.match(thinkwell?.title ?? "", /AI Engineer/i);
    assert.match(thinkwell?.location ?? "", /Remote/i);
    assert.equal((thinkwell?.location ?? "").length < 80, true);
    assert.equal(/thinkwell-ai\.online|consulting/i.test(thinkwell?.location ?? ""), false);
    assert.equal(thinkwell?.hiringContact, "terawhale@thinkwell-ai.online");
    assert.equal(thinkwell?.founderContact, null);

    const zoo = parseHnPostText(unstructured.zoo ?? "", { threadKind: "hiring", commentId: 2 });
    assert.equal(zoo?.companyName, "Zoo");
    assert.match(zoo?.companyWebsite ?? "", /zoo\.dev/);
    assert.equal(zoo?.founderContact, "zach@zoo.dev");

    const street = parseHnPostText(unstructured.solutionStreet ?? "", { threadKind: "hiring", commentId: 3 });
    assert.equal(street?.companyName, "Solution Street");
    assert.equal(street?.title.includes("Northern Virginia"), false);
    assert.match(street?.location ?? "", /Washington DC|Northern Virginia/i);

    const recruiter = parseHnPostText(unstructured.heySupport ?? "", { threadKind: "hiring", commentId: 4 });
    assert.equal(recruiter?.companyName, "HeySupport");
    assert.match(recruiter?.title ?? "", /Software Engineer/i);
    assert.equal(recruiter?.hiringContact, "hr@heysupport.net");
  });
});

describe("phase 3A company identity and qualification", () => {
  it("does not treat YC affiliation as proof of early stage", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Taskade",
      texts: [{ text: "Taskade is a YC company building collaborative AI products.", sourceUrl: "https://taskade.example", confidence: "high" }],
      ycAffiliation: "confirmed",
      ycBatch: "Summer 2020",
    });
    assert.equal(intelligence.ycAffiliation, "confirmed");
    assert.equal(intelligence.fundingStage, null);
    assert.equal(intelligence.qualification, "needs_research");
  });

  it("keeps unknown stage and size in needs research rather than outside target", () => {
    assert.equal(
      classifyQualification({
        companyType: "unknown",
        fundingStage: null,
        employeeCount: null,
        buildsAiProducts: null,
      }),
      "needs_research",
    );
  });

  it("classifies staffing firms and large enterprises as outside target", () => {
    const staffing = extractCompanyIntelligence({
      name: "Turing",
      texts: [{ text: "Turing is a talent marketplace and staffing company that helps enterprises hire developers.", sourceUrl: "https://turing.example", confidence: "high" }],
    });
    assert.equal(staffing.qualification, "outside_target");
    const enterprise = extractCompanyIntelligence({
      name: "Palantir",
      texts: [{ text: "Palantir is a public company and enterprise software company with thousands of employees.", sourceUrl: "https://palantir.example", confidence: "high" }],
    });
    assert.equal(enterprise.qualification, "outside_target");
  });

  it("ignores unrelated funding mentions and unofficial directory websites", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Palantir",
      website: "https://www.palantir.com",
      texts: [
        {
          text: "Two former Palantir employees secure $20 million in Series A funding for a patent startup.",
          sourceUrl: "https://fortune.com/example",
          confidence: "medium",
        },
      ],
    });
    assert.equal(intelligence.fundingStage, null);
    assert.equal(officialCompanyWebsite("https://docs.google.com/document/d/123"), null);
    assert.equal(officialCompanyWebsite("https://pitchbook.com/profiles/company/palantir"), null);
  });

  it("does not treat a founding year as an employee count", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Sluicebox",
      texts: [{ text: "Sluicebox Founded · 2024 Employees · 14", sourceUrl: "https://pitchbook.example/sluicebox", confidence: "medium" }],
    });
    assert.equal(intelligence.employeeCount, 14);
    assert.equal(intelligence.employeeRange, "11-50");
  });

  it("classifies seed product companies as primary targets", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Lumenstack",
      texts: [{ text: "Lumenstack is a seed-stage product company with a team of 8. We build AI-powered developer tools.", sourceUrl: "https://lumenstack.example", confidence: "high" }],
    });
    assert.equal(intelligence.qualification, "primary");
    assert.equal(intelligence.fundingStage, "seed-stage");
    assert.equal(intelligence.employeeCount, 8);
  });

  it("classifies incomplete early-stage startups as likely primary", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Pango.ai",
      texts: [{ text: "Pango.ai (YC S26) is hiring a Founding Engineer. We are at the very start of building AI agents for e-commerce.", sourceUrl: "https://news.ycombinator.com/item?id=1", confidence: "high" }],
      ycAffiliation: "confirmed",
      ycBatch: "Summer 2026",
      jobTitles: ["Founding Engineer (Full-stack)"],
    });
    assert.equal(intelligence.fundingStage, null);
    assert.equal(intelligence.qualification, "likely_primary");
  });

  it("does not treat a historical seed round as the current funding stage", () => {
    const intelligence = extractCompanyIntelligence({
      name: "Taskade",
      texts: [{ text: "Taskade was founded in 2017. Total funding: $5 million (seed round, October 2019).", sourceUrl: "https://aiwiki.example/taskade", confidence: "medium" }],
    });
    assert.equal(intelligence.fundingStage, null);
    assert.equal(intelligence.fundingStageStatus, "historical");
    assert.equal(intelligence.historicalFundingStage, "seed");
  });

  it("prefers a recent first-party headcount over a conflicting directory snippet", () => {
    const intelligence = extractCompanyIntelligence({
      name: "NetBird",
      texts: [
        { text: "NetBird is a ~30 person post Series A team in Berlin.", sourceUrl: "https://news.ycombinator.com/item?id=2", confidence: "high" },
        { text: "NetBird Employees · 1-10", sourceUrl: "https://prospeo.example/netbird", confidence: "medium" },
      ],
    });
    assert.equal(intelligence.employeeCount, 30);
    assert.equal(intelligence.fundingStage, "series a");
  });

  it("does not guess a company domain or keep an unverified website", async () => {
    const db = openDatabase(":memory:");
    try {
      persistRetrievedJob(
        db,
        {
          companyName: "Turquoise",
          title: "Software Engineer",
          description: "Turquoise is hiring a software engineer for product work. ".repeat(12),
          location: "Remote, US",
          workplaceType: "remote",
          employmentType: "full-time",
          salaryMin: null,
          salaryMax: null,
          salaryCurrency: null,
          salaryInterval: null,
          salaryText: null,
          applicationUrl: "https://news.ycombinator.com/item?id=77",
          sourceUrl: "https://news.ycombinator.com/item?id=77",
          canonicalUrl: "https://news.ycombinator.com/item?id=77",
          provider: "hacker-news",
          boardId: "50716606",
          externalId: "77",
          careersUrl: null,
          postingStatus: "open",
          retrievalError: null,
        },
        [],
      );
      let fetchedGuess = false;
      const report = await runCompanyQualification(db, {
        resolveDns: false,
        searchBudget: 0,
        sampleNames: ["Turquoise"],
        fetchImpl: async (url: string) => {
          if (url.includes("turquoise.com")) {
            fetchedGuess = true;
          }
          return htmlResponse("<html><title>Unrelated</title></html>");
        },
      });
      assert.equal(fetchedGuess, false);
      assert.equal(report.companies[0]?.website, null);
      assert.equal(report.companies[0]?.identityVerified, false);
    } finally {
      db.close();
    }
  });

  it("shares one canonical company record across sources with the same domain", () => {
    const db = openDatabase(":memory:");
    try {
      persistRetrievedJob(
        db,
        {
          companyName: "Lumenstack",
          title: "Founding Engineer",
          description: "Seed product company. ".repeat(20),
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
          companyWebsite: "https://lumenstack.example",
        },
        [],
      );
      persistRetrievedJob(
        db,
        {
          companyName: "Lumenstack",
          title: "Founding Engineer",
          description: "HN post for the same company. ".repeat(20),
          location: "Remote, US",
          workplaceType: "remote",
          employmentType: "full-time",
          salaryMin: null,
          salaryMax: null,
          salaryCurrency: null,
          salaryInterval: null,
          salaryText: null,
          applicationUrl: "https://news.ycombinator.com/item?id=1001",
          sourceUrl: "https://news.ycombinator.com/item?id=1001",
          canonicalUrl: "https://news.ycombinator.com/item?id=1001",
          provider: "hacker-news",
          boardId: "50716606",
          externalId: "1001",
          careersUrl: null,
          postingStatus: "open",
          retrievalError: null,
          companyWebsite: "https://lumenstack.example",
          verificationStatus: "recently_posted",
        },
        [],
      );
      const ids = db.prepare("SELECT DISTINCT company_id AS id FROM jobs").all() as Array<{ id: number }>;
      assert.equal(ids.length, 1);
    } finally {
      db.close();
    }
  });

  it("does not collapse distinct Hacker News employers onto one thread company", () => {
    const db = openDatabase(":memory:");
    try {
      const first = resolveCanonicalCompany(db, {
        name: "Sluicebox",
        website: "https://sluicebox.example",
        source: "hacker-news",
        sourceId: "hacker-news:sluicebox",
        now: new Date().toISOString(),
      });
      const second = resolveCanonicalCompany(db, {
        name: "Tasig",
        website: "https://tasig.example",
        source: "hacker-news",
        sourceId: "hacker-news:tasig",
        now: new Date().toISOString(),
      });
      assert.notEqual(first, second);
      persistRetrievedJob(
        db,
        {
          companyName: "Sluicebox",
          title: "Senior AI Product Engineer",
          description: "Remote US product role. ".repeat(20),
          location: "Remote, US",
          workplaceType: "remote",
          employmentType: "full-time",
          salaryMin: null,
          salaryMax: null,
          salaryCurrency: null,
          salaryInterval: null,
          salaryText: null,
          applicationUrl: "https://news.ycombinator.com/item?id=11",
          sourceUrl: "https://news.ycombinator.com/item?id=11",
          canonicalUrl: "https://news.ycombinator.com/item?id=11",
          provider: "hacker-news",
          boardId: "50716606",
          externalId: "11",
          careersUrl: null,
          postingStatus: "open",
          retrievalError: null,
          companyWebsite: "https://sluicebox.example",
        },
        [],
      );
      persistRetrievedJob(
        db,
        {
          companyName: "Tasig",
          title: "Founding engineer",
          description: "Remote US founding role. ".repeat(20),
          location: "Remote, US",
          workplaceType: "remote",
          employmentType: "full-time",
          salaryMin: null,
          salaryMax: null,
          salaryCurrency: null,
          salaryInterval: null,
          salaryText: null,
          applicationUrl: "https://news.ycombinator.com/item?id=12",
          sourceUrl: "https://news.ycombinator.com/item?id=12",
          canonicalUrl: "https://news.ycombinator.com/item?id=12",
          provider: "hacker-news",
          boardId: "50716606",
          externalId: "12",
          careersUrl: null,
          postingStatus: "open",
          retrievalError: null,
          companyWebsite: "https://tasig.example",
        },
        [],
      );
      const ids = db.prepare("SELECT DISTINCT company_id AS id FROM jobs").all() as Array<{ id: number }>;
      assert.equal(ids.length, 2);
      reconcileJobCompanies(db);
    } finally {
      db.close();
    }
  });

  it("researches a company once, caches the result, and stays within the search budget", async () => {
    const db = openDatabase(":memory:");
    try {
      persistRetrievedJob(
        db,
        {
          companyName: "Sluicebox",
          title: "Senior AI Product Engineer",
          description: "Sluicebox builds workflow software. ".repeat(15),
          location: "Remote, US",
          workplaceType: "remote",
          employmentType: "full-time",
          salaryMin: null,
          salaryMax: null,
          salaryCurrency: null,
          salaryInterval: null,
          salaryText: null,
          applicationUrl: "https://sluicebox.example/careers",
          sourceUrl: "https://sluicebox.example/careers",
          canonicalUrl: "https://sluicebox.example/careers",
          provider: "greenhouse",
          boardId: "sluicebox",
          externalId: "ai-product",
          careersUrl: "https://sluicebox.example/careers",
          postingStatus: "open",
          retrievalError: null,
          companyWebsite: "https://sluicebox.example",
        },
        [],
      );

      let searches = 0;
      const client: SearchClient = {
        provider: "brave",
        costPerRequestUsd: 0.005,
        async search() {
          searches += 1;
          return [
            {
              title: "Sluicebox",
              url: "https://sluicebox.example",
              description: "Sluicebox is a seed-stage product company with 12 employees building AI-powered tools.",
            },
          ];
        },
      };

      const first = await runCompanyQualification(db, {
        resolveDns: false,
        searchClient: client,
        searchBudget: 1,
        sampleNames: ["Sluicebox"],
        fetchImpl: async (url: string) => {
          if (url.includes("sluicebox.example")) {
            return htmlResponse("<html><title>Sluicebox</title><meta name='description' content='Workflow software for operators.'></html>");
          }
          return htmlResponse("<html></html>",);
        },
      });
      assert.equal(first.companies[0]?.name.includes("Sluicebox"), true);
      assert.equal(searches, 1);
      const second = await runCompanyQualification(db, {
        resolveDns: false,
        searchClient: client,
        searchBudget: 1,
        sampleNames: ["Sluicebox"],
        fetchImpl: async () => htmlResponse("<html></html>"),
      });
      assert.equal(second.cached, 1);
      assert.equal(searches, 1);
    } finally {
      db.close();
    }
  });
});
