import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { detectAts, looksLikeCareersUrl, pageLooksLikeCareers } from "../dist/ats.js";
import { openDatabase } from "../dist/db.js";
import { discoverCareerSource } from "../dist/discoverCareers.js";
import { safeFetch } from "../dist/http.js";
import {
  CompanyImportError,
  importCompanies,
  listCompanies,
  readCompanyList,
} from "../dist/importCompanies.js";
import { parseHttpUrl, UnsafeUrlError } from "../dist/safeUrl.js";
import {
  fetchYcOssHiringCompanies,
  parseYcOssCompanies,
  selectHiringSample,
  YcOssError,
} from "../dist/ycOss.js";

function jsonResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe("company import", () => {
  it("rejects a malformed company list", () => {
    assert.throws(
      () =>
        readCompanyList(
          join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "companies.malformed.json"),
        ),
      (error: unknown) => error instanceof CompanyImportError,
    );
  });

  it("does not create duplicate companies on a second import", () => {
    const db = openDatabase(":memory:");
    const companies = readCompanyList(
      join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "companies.manual.json"),
    );

    try {
      const first = importCompanies(db, companies.slice(0, 3), "manual", new Date("2026-12-28T12:00:00.000Z"));
      const second = importCompanies(db, companies.slice(0, 3), "manual", new Date("2026-12-28T13:00:00.000Z"));
      assert.equal(first.imported, 3);
      assert.equal(first.total, 3);
      assert.equal(second.imported, 0);
      assert.equal(second.updated, 3);
      assert.equal(second.total, 3);
      assert.equal(listCompanies(db).length, 3);
    } finally {
      db.close();
    }
  });
});

describe("YC OSS import", () => {
  it("maps a hiring fixture and prefers a small sample with websites", () => {
    const payload = JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "yc-oss.hiring.example.json"),
        "utf8",
      ),
    ) as unknown;
    const companies = parseYcOssCompanies(payload);
    const sample = selectHiringSample(companies, 20);

    assert.equal(companies[0]?.name, "Northwind Robotics");
    assert.equal(companies[0]?.ycBatch, "Winter 2024");
    assert.equal(companies[0]?.hiringHint, true);
    assert.equal(sample.length, 1);
    assert.equal(sample[0]?.sourceId, "101");
    assert.equal(
      companies.some((company) => company.website === "https://lnkd.in/example"),
      true,
    );
  });

  it("rejects a malformed YC OSS payload", () => {
    const payload = JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "yc-oss.malformed.json"),
        "utf8",
      ),
    ) as unknown;
    assert.throws(() => parseYcOssCompanies(payload), YcOssError);
  });

  it("does not duplicate YC OSS companies on a second import", () => {
    const db = openDatabase(":memory:");
    const payload = JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "yc-oss.hiring.example.json"),
        "utf8",
      ),
    ) as unknown;
    const companies = selectHiringSample(parseYcOssCompanies(payload), 20);

    try {
      const first = importCompanies(db, companies, "yc-oss");
      const second = importCompanies(db, companies, "yc-oss");
      assert.equal(first.imported, 1);
      assert.equal(second.imported, 0);
      assert.equal(second.updated, 1);
      assert.equal(second.total, 1);
    } finally {
      db.close();
    }
  });

  it("reports a failed YC OSS fetch separately from an empty list", async () => {
    await assert.rejects(
      () =>
        fetchYcOssHiringCompanies({
          resolveDns: false,
          fetchImpl: async () => jsonResponse("unavailable", 503),
        }),
      /status 503/,
    );
  });
});

describe("safe URLs and HTTP", () => {
  it("rejects unsafe URLs", () => {
    assert.throws(() => parseHttpUrl("file:///etc/passwd"), UnsafeUrlError);
    assert.throws(() => parseHttpUrl("http://127.0.0.1/careers"), UnsafeUrlError);
    assert.throws(() => parseHttpUrl("http://localhost/jobs"), UnsafeUrlError);
    assert.throws(() => parseHttpUrl("https://user:pass@example.com"), UnsafeUrlError);
  });

  it("follows a legitimate redirect", async () => {
    const result = await safeFetch("https://example.com/start", {
      resolveDns: false,
      fetchImpl: async (url) => {
        if (url === "https://example.com/start") {
          return jsonResponse("", 302, { location: "https://example.com/careers" });
        }
        return jsonResponse("<html>jobs</html>", 200, { "content-type": "text/html" });
      },
    });

    assert.equal(result.url, "https://example.com/careers");
    assert.equal(result.body, "<html>jobs</html>");
  });

  it("reports a failed fetch separately from an empty page", async () => {
    await assert.rejects(
      () =>
        safeFetch("https://example.com/missing", {
          resolveDns: false,
          fetchImpl: async () => jsonResponse("nope", 503),
        }),
      /status 503/,
    );
  });
});

describe("ATS detection and careers discovery", () => {
  it("recognizes Greenhouse, Lever, and Ashby board URLs", () => {
    assert.deepEqual(detectAts("https://boards.greenhouse.io/retool/jobs/123"), {
      provider: "greenhouse",
      boardId: "retool",
      careersUrl: "https://boards.greenhouse.io/retool",
    });
    assert.deepEqual(detectAts("https://jobs.lever.co/exampleco/abcd"), {
      provider: "lever",
      boardId: "exampleco",
      careersUrl: "https://jobs.lever.co/exampleco",
    });
    assert.deepEqual(detectAts("https://jobs.ashbyhq.com/exampleco"), {
      provider: "ashby",
      boardId: "exampleco",
      careersUrl: "https://jobs.ashbyhq.com/exampleco",
    });
    assert.equal(looksLikeCareersUrl("https://example.com/careers"), true);
    assert.equal(
      looksLikeCareersUrl("https://example.com/_next/static/chunks/careers/layout.js"),
      false,
    );
    assert.equal(looksLikeCareersUrl("https://example.com/jobs/_payload.json"), false);
    assert.equal(looksLikeCareersUrl("https://www.linkedin.com/jobs"), false);
    assert.equal(looksLikeCareersUrl("https://www.trycardinal.com/agents/champion-changed-jobs"), false);
    assert.equal(looksLikeCareersUrl("https://www.trycardinal.com/careers"), true);
    assert.equal(looksLikeCareersUrl("https://jobs.dropbox.com"), true);
    assert.equal(pageLooksLikeCareers("<title>Careers | Example</title>"), true);
    assert.equal(pageLooksLikeCareers("<title>Blink</title>"), false);
  });

  it("caches a successful discovery and keeps unresolved companies visible", async () => {
    const directory = mkdtempSync(join(tmpdir(), "career-radar-phase1-"));
    const db = openDatabase(join(directory, "test.sqlite"));
    importCompanies(
      db,
      [
        {
          sourceId: "resolved-co",
          name: "Resolved Co",
          website: "https://resolved.example",
        },
        {
          sourceId: "missing-site",
          name: "Missing Site",
          website: null,
        },
      ],
      "manual",
    );

    let fetches = 0;
    const fetchImpl = async (url: string) => {
      fetches += 1;
      if (url === "https://resolved.example/" || url === "https://resolved.example") {
        return jsonResponse('<a href="https://jobs.resolved.example">Jobs</a>');
      }
      if (url === "https://jobs.resolved.example/" || url === "https://jobs.resolved.example") {
        return jsonResponse('<a href="https://boards.greenhouse.io/resolvedco">Open roles</a>');
      }
      return jsonResponse("missing", 404);
    };

    try {
      const companies = listCompanies(db);
      const resolved = companies.find((company) => company.sourceId === "resolved-co");
      const missing = companies.find((company) => company.sourceId === "missing-site");
      assert.ok(resolved);
      assert.ok(missing);

      const first = await discoverCareerSource(db, resolved, {
        resolveDns: false,
        fetchImpl,
        now: new Date("2026-12-28T12:00:00.000Z"),
      });
      const second = await discoverCareerSource(db, resolved, {
        resolveDns: false,
        fetchImpl,
        now: new Date("2026-12-28T13:00:00.000Z"),
      });
      const unresolved = await discoverCareerSource(db, missing, {
        resolveDns: false,
        fetchImpl,
        now: new Date("2026-12-28T12:00:00.000Z"),
      });

      assert.equal(first.status, "resolved");
      assert.equal(first.provider, "greenhouse");
      assert.equal(first.boardId, "resolvedco");
      assert.equal(first.cached, false);
      assert.equal(second.cached, true);
      assert.equal(fetches, 2);
      assert.equal(unresolved.status, "unresolved");
      assert.equal(unresolved.error, "Company website is missing.");
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not treat a LinkedIn redirect or a generic jobs path as a careers page", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [
        { sourceId: "linkedin-co", name: "LinkedIn Co", website: "https://lnkd.in/example" },
        { sourceId: "spa-co", name: "SPA Co", website: "https://spa.example" },
        { sourceId: "dover-co", name: "Dover Co", website: "https://doverco.example" },
        { sourceId: "rebrand-co", name: "Rebrand Co", website: "https://rebrand.example" },
      ],
      "yc-oss",
    );

    const fetchImpl = async (url: string) => {
      if (url === "https://lnkd.in/example" || url === "https://lnkd.in/example/") {
        return jsonResponse("", 302, { location: "https://www.linkedin.com/company/example" });
      }
      if (url.startsWith("https://www.linkedin.com/")) {
        return jsonResponse("<html><title>LinkedIn</title><a href='https://www.linkedin.com/jobs'>Jobs</a></html>");
      }
      if (url === "https://spa.example/" || url === "https://spa.example") {
        return jsonResponse("<html><title>SPA Co</title><p>Build apps</p></html>");
      }
      if (url.startsWith("https://spa.example/")) {
        return jsonResponse("<html><title>SPA Co</title><div id='app'></div></html>");
      }
      if (url === "https://doverco.example/" || url === "https://doverco.example") {
        return jsonResponse('<html><title>Dover Co</title><a href="https://app.dover.com/jobs/doverco">Jobs</a></html>');
      }
      if (url === "https://app.dover.com/jobs/doverco" || url === "https://app.dover.com/jobs/doverco/") {
        return jsonResponse("", 302, { location: "https://jobs.dover.com/doverco" });
      }
      if (url.startsWith("https://jobs.dover.com/doverco")) {
        return jsonResponse('<html><title>Dover</title><a href="https://jobs.dover.com">Dover jobs</a><p>Open roles</p></html>');
      }
      if (url === "https://rebrand.example/" || url === "https://rebrand.example") {
        return jsonResponse("", 302, { location: "https://rebrand.ai/" });
      }
      if (url === "https://rebrand.ai/" || url === "https://rebrand.ai") {
        return jsonResponse('<html><title>Rebrand Co</title><a href="https://rebrand.ai/careers">Careers</a></html>');
      }
      if (url === "https://rebrand.ai/careers" || url === "https://rebrand.ai/careers/") {
        return jsonResponse("<html><title>Careers | Rebrand Co</title><p>Open roles</p></html>");
      }
      return jsonResponse("missing", 404);
    };

    try {
      const companies = listCompanies(db);
      const linkedin = companies.find((company) => company.sourceId === "linkedin-co");
      const spa = companies.find((company) => company.sourceId === "spa-co");
      const dover = companies.find((company) => company.sourceId === "dover-co");
      const rebrand = companies.find((company) => company.sourceId === "rebrand-co");
      assert.ok(linkedin);
      assert.ok(spa);
      assert.ok(dover);
      assert.ok(rebrand);

      const linkedinResult = await discoverCareerSource(db, linkedin, { resolveDns: false, fetchImpl });
      const spaResult = await discoverCareerSource(db, spa, { resolveDns: false, fetchImpl });
      const doverResult = await discoverCareerSource(db, dover, { resolveDns: false, fetchImpl });
      const rebrandResult = await discoverCareerSource(db, rebrand, { resolveDns: false, fetchImpl });

      assert.equal(linkedinResult.status, "unresolved");
      assert.equal(spaResult.status, "unresolved");
      assert.equal(doverResult.status, "resolved");
      assert.equal(doverResult.careersUrl, "https://jobs.dover.com/doverco");
      assert.equal(rebrandResult.status, "resolved");
      assert.equal(rebrandResult.careersUrl, "https://rebrand.ai/careers");
    } finally {
      db.close();
    }
  });

  it("records a failed discovery when the website cannot be fetched", async () => {
    const db = openDatabase(":memory:");
    importCompanies(
      db,
      [{ sourceId: "down", name: "Down Co", website: "https://down.example" }],
      "manual",
    );

    try {
      const company = listCompanies(db)[0];
      assert.ok(company);
      const result = await discoverCareerSource(db, company, {
        resolveDns: false,
        fetchImpl: async () => jsonResponse("unavailable", 500),
      });
      assert.equal(result.status, "failed");
      assert.match(result.error ?? "", /status 500/);
    } finally {
      db.close();
    }
  });
});
