import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectAts, looksLikeCareersUrl } from "../dist/ats.js";
import { openDatabase } from "../dist/db.js";
import { discoverCareerSource, discoverCareerSources } from "../dist/discoverCareers.js";
import { importCompanies, listCompanies } from "../dist/importCompanies.js";
import {
  buildCareersSearchQueries,
  resultMatchesCompany,
  type SearchClient,
  type SearchResult,
} from "../dist/searchApi.js";

function jsonResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

function companyRecord(overrides: Partial<ReturnType<typeof listCompanies>[number]> = {}) {
  return {
    id: 1,
    source: "yc-oss",
    sourceId: "acme",
    name: "Acme Robotics",
    website: "https://acme.example",
    canonicalDomain: "acme.example",
    ycBatch: "W26",
    industry: "B2B",
    teamSize: 8,
    location: "Remote",
    hiringHint: true,
    lastSeen: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("Phase 1B ATS detection", () => {
  it("recognizes Dover, Workable, Rippling, and Notion hiring pages", () => {
    assert.deepEqual(detectAts("https://jobs.dover.com/autostep"), {
      provider: "dover",
      boardId: "autostep",
      careersUrl: "https://jobs.dover.com/autostep",
    });
    assert.deepEqual(detectAts("https://apply.workable.com/exampleco/"), {
      provider: "workable",
      boardId: "exampleco",
      careersUrl: "https://apply.workable.com/exampleco",
    });
    assert.deepEqual(detectAts("https://ats.rippling.com/exampleco/jobs"), {
      provider: "rippling",
      boardId: "exampleco",
      careersUrl: "https://ats.rippling.com/exampleco/jobs",
    });
    assert.equal(detectAts("https://www.joinspine.ai/compare/rippling"), null);
    assert.equal(looksLikeCareersUrl("https://joinkuli.notion.site/Join-Kuli-abc"), true);
    assert.equal(detectAts("https://joinkuli.notion.site/Join-Kuli-abc")?.provider, "notion");
    assert.equal(looksLikeCareersUrl("https://careers.tryhelium.com/"), true);
  });

  it("accepts a company careers subdomain with an empty path", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [{ sourceId: "helium-co", name: "Helium Co", website: "https://helium.example" }],
      "yc-oss",
    );
    const fetchImpl = async (url: string) => {
      if (url === "https://helium.example/" || url === "https://helium.example") {
        return jsonResponse('<html><title>Helium Co</title><a href="https://careers.helium.example/">Careers</a></html>');
      }
      if (url === "https://careers.helium.example/" || url === "https://careers.helium.example") {
        return jsonResponse("<html><title>Careers | Helium Co</title><h1>Join our team</h1></html>");
      }
      return jsonResponse("missing", 404);
    };

    try {
      const company = listCompanies(db)[0];
      assert.ok(company);
      const result = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl,
        searchClient: null,
      });
      assert.equal(result.status, "resolved");
      assert.equal(result.careersUrl, "https://careers.helium.example/");
    } finally {
      db.close();
    }
  });

  it("finds an embedded Greenhouse board on a custom careers page", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [{ sourceId: "embed-co", name: "Embed Co", website: "https://embed.example" }],
      "yc-oss",
    );
    const fetchImpl = async (url: string) => {
      if (url === "https://embed.example/" || url === "https://embed.example") {
        return jsonResponse('<html><title>Embed Co</title><a href="/careers">Careers</a></html>');
      }
      if (url === "https://embed.example/careers") {
        return jsonResponse(
          '<html><title>Careers | Embed Co</title><iframe src="https://boards.greenhouse.io/embed/job_board?for=embedco"></iframe></html>',
        );
      }
      return jsonResponse("missing", 404);
    };

    try {
      const company = listCompanies(db)[0];
      assert.ok(company);
      const result = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl,
        searchClient: null,
      });
      assert.equal(result.status, "resolved");
      assert.equal(result.provider, "greenhouse");
      assert.equal(result.boardId, "embedco");
    } finally {
      db.close();
    }
  });
});

describe("Phase 1B search fallback", () => {
  it("builds targeted queries from the company name and domain", () => {
    const queries = buildCareersSearchQueries(companyRecord());
    assert.deepEqual(queries, [
      'site:acme.example careers OR jobs OR "join us"',
      '"Acme Robotics" careers acme.example',
    ]);
  });

  it("rejects search hits for a similarly named unrelated company", () => {
    const company = companyRecord();
    const unrelated: SearchResult = {
      title: "Acme Plumbing careers",
      url: "https://acmeplumbing.example/careers",
      description: "Jobs at Acme Plumbing",
    };
    const official: SearchResult = {
      title: "Careers at Acme Robotics",
      url: "https://acme.example/careers",
      description: "Open roles at acme.example",
    };
    assert.equal(resultMatchesCompany(unrelated, company), false);
    assert.equal(resultMatchesCompany(official, company), true);
  });

  it("uses search fallback, ignores invalid pages, and caches the successful discovery", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [{ sourceId: "search-co", name: "Search Co", website: "https://searchco.example" }],
      "yc-oss",
    );

    let searches = 0;
    const searchClient: SearchClient = {
      provider: "brave",
      costPerRequestUsd: 0.005,
      async search() {
        searches += 1;
        return [
          {
            title: "Search Co jobs",
            url: "https://searchco.example/jobs",
            description: "Search Co careers",
          },
          {
            title: "Other Search Co",
            url: "https://othersearch.example/careers",
            description: "Unrelated company",
          },
        ];
      },
    };

    const fetchImpl = async (url: string) => {
      if (url === "https://searchco.example/" || url === "https://searchco.example") {
        return jsonResponse("<html><title>Search Co</title><p>Product homepage</p></html>");
      }
      if (url.startsWith("https://searchco.example/")) {
        if (url.includes("/jobs")) {
          return jsonResponse("<html><title>Search Co</title><div id='app'></div></html>");
        }
        return jsonResponse("missing", 404);
      }
      if (url === "https://jobs.ashbyhq.com/searchco") {
        return jsonResponse("<html><title>Search Co jobs</title><p>Open roles</p></html>");
      }
      return jsonResponse("missing", 404);
    };

    const usage = {
      requests: 0,
      cachedHits: 0,
      estimatedCostUsd: 0,
      budget: 4,
      provider: "brave",
      skippedReason: null,
    };

    try {
      const company = listCompanies(db)[0];
      assert.ok(company);

      const unresolved = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl,
        searchClient,
        searchUsage: usage,
        now: new Date("2026-12-28T12:00:00.000Z"),
      });
      assert.equal(unresolved.status, "unresolved");
      assert.equal(searches, 2);

      const ashbyClient: SearchClient = {
        ...searchClient,
        async search() {
          searches += 1;
          return [
            {
              title: "Search Co jobs",
              url: "https://jobs.ashbyhq.com/searchco",
              description: "Open roles at Search Co",
            },
          ];
        },
      };

      const resolved = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl,
        searchClient: ashbyClient,
        searchUsage: usage,
        refresh: true,
        now: new Date("2026-12-28T13:00:00.000Z"),
      });
      const cached = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl,
        searchClient: ashbyClient,
        searchUsage: usage,
        now: new Date("2026-12-28T14:00:00.000Z"),
      });

      assert.equal(resolved.status, "resolved");
      assert.equal(resolved.provider, "ashby");
      assert.equal(resolved.discoveryMethod, "search");
      assert.equal(cached.cached, true);
      assert.equal(searches, 3);
    } finally {
      db.close();
    }
  });

  it("rejects a search hit whose ATS board belongs to a different company", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [{ sourceId: "cerulion", name: "Cerulion", website: "https://cerulion.example" }],
      "yc-oss",
    );
    const searchClient: SearchClient = {
      provider: "brave",
      costPerRequestUsd: 0.005,
      async search() {
        return [
          {
            title: "Cerulion | MA AI Hub Job Board",
            url: "https://jobs.aihub.example/companies/cerulion",
            description: "Cerulion is hiring",
          },
        ];
      },
    };
    const fetchImpl = async (url: string) => {
      if (url === "https://cerulion.example/" || url === "https://cerulion.example") {
        return jsonResponse("<html><title>Cerulion</title></html>");
      }
      if (url.startsWith("https://cerulion.example/")) {
        return jsonResponse("missing", 404);
      }
      if (url === "https://jobs.aihub.example/companies/cerulion") {
        return jsonResponse(
          '<html><title>Cerulion | MA AI Hub Job Board</title><a href="https://apply.workable.com/masstech">Open roles</a></html>',
        );
      }
      if (url === "https://apply.workable.com/masstech") {
        return jsonResponse("<html><title>Massachusetts Technology Collaborative - Current Openings</title></html>");
      }
      return jsonResponse("missing", 404);
    };

    try {
      const company = listCompanies(db)[0];
      assert.ok(company);
      const result = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl,
        searchClient,
      });
      assert.equal(result.status, "unresolved");
    } finally {
      db.close();
    }
  });

  it("gives each unresolved company one search before using leftover budget", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [
        { sourceId: "one", name: "One Co", website: "https://one.example" },
        { sourceId: "two", name: "Two Co", website: "https://two.example" },
      ],
      "yc-oss",
    );

    const queries: string[] = [];
    const searchClient: SearchClient = {
      provider: "brave",
      costPerRequestUsd: 0.005,
      async search(query: string) {
        queries.push(query);
        return [];
      },
    };
    const fetchImpl = async (url: string) => {
      if (url === "https://one.example/" || url === "https://one.example") {
        return jsonResponse("<html><title>One Co</title></html>");
      }
      if (url === "https://two.example/" || url === "https://two.example") {
        return jsonResponse("<html><title>Two Co</title></html>");
      }
      return jsonResponse("missing", 404);
    };
    const usage = {
      requests: 0,
      cachedHits: 0,
      estimatedCostUsd: 0,
      budget: 3,
      provider: "brave",
      skippedReason: null,
    };

    try {
      await discoverCareerSources(db, listCompanies(db), {
        resolveDns: false,
        fetchImpl,
        searchClient,
        searchUsage: usage,
        searchBudget: 3,
      });
      assert.deepEqual(queries.slice(0, 2), [
        'site:one.example careers OR jobs OR "join us"',
        'site:two.example careers OR jobs OR "join us"',
      ]);
      assert.equal(queries.length, 3);
      assert.equal(usage.requests, 3);
    } finally {
      db.close();
    }
  });
});
