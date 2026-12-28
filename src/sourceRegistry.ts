import { defaultRadarDatabasePath, openRadarDatabase } from "./radarDb.js";

export type SourceCheckStatus = "ok" | "empty" | "error" | "restricted" | "manual" | "deferred";

export type SourceRegistryEntry = {
  id: string;
  name: string;
  url: string;
  accessMethod: string;
  terms: string;
  rateLimits: string;
  authentication: string;
  cost: string;
  storage: string;
  lastCheck: string | null;
  status: SourceCheckStatus | "unverified";
  failureReason: string | null;
};

export type SourceCheck = {
  source: string;
  status: SourceCheckStatus;
  failureReason: string | null;
  checkedAt: string;
};

const registry: Omit<SourceRegistryEntry, "lastCheck" | "status" | "failureReason">[] = [
  {
    id: "yc",
    name: "YC Company Directory and YC Jobs",
    url: "https://www.ycombinator.com/companies",
    accessMethod: "Manual review or seed import",
    terms: "YC terms prohibit scraping, robots, and data mining. No official directory API.",
    rateLimits: "n/a",
    authentication: "None for public pages",
    cost: "Free to view",
    storage: "Manual notes only",
  },
  {
    id: "hackernews",
    name: "Hacker News Who's Hiring",
    url: "https://hacker-news.firebaseio.com/v0/",
    accessMethod: "Official read-only Firebase API",
    terms: "Public HN data via the official API. Bound requests. Store sourced excerpts with attribution.",
    rateLimits: "No documented rate limit; bound comments and stories",
    authentication: "None",
    cost: "Free",
    storage: "Sourced excerpts with attribution",
  },
  {
    id: "a16z",
    name: "a16z jobs",
    url: "https://jobs.a16z.com/",
    accessMethod: "Manual review",
    terms: "Talentplace terms prohibit robots, crawlers, and scrapers. No documented public API.",
    rateLimits: "n/a",
    authentication: "None for public pages",
    cost: "Free to view",
    storage: "Manual notes only",
  },
  {
    id: "sequoia",
    name: "Sequoia jobs",
    url: "https://jobs.sequoiacap.com/",
    accessMethod: "Manual review",
    terms: "Public Getro board with no documented public API. robots.txt allows crawl, which is not aggregation permission.",
    rateLimits: "n/a",
    authentication: "None for public pages",
    cost: "Free to view",
    storage: "Manual notes only",
  },
  {
    id: "accel",
    name: "Accel jobs",
    url: "https://jobs.accel.com/",
    accessMethod: "Manual review",
    terms: "Public Getro board with no documented public API.",
    rateLimits: "n/a",
    authentication: "None for public pages",
    cost: "Free to view",
    storage: "Manual notes only",
  },
  {
    id: "techstars",
    name: "Techstars jobs",
    url: "https://jobs.techstars.com/",
    accessMethod: "Manual review",
    terms: "Techstars terms prohibit bots, scrapers, and data mining.",
    rateLimits: "n/a",
    authentication: "None for public pages",
    cost: "Free to view",
    storage: "Manual notes only",
  },
  {
    id: "greenhouse",
    name: "Greenhouse Job Board API",
    url: "https://boards-api.greenhouse.io/v1/boards/{board}/jobs",
    accessMethod: "Documented public board API",
    terms: "Employer-specific board token. GET jobs do not need the application key.",
    rateLimits: "May be rate limited; bound requests",
    authentication: "None for public reads",
    cost: "Free",
    storage: "Listing facts",
  },
  {
    id: "lever",
    name: "Lever postings API",
    url: "https://api.lever.co/v0/postings/{site}",
    accessMethod: "Documented public postings API",
    terms: "Employer-specific site name. Published postings are publicly viewable.",
    rateLimits: "Bound requests",
    authentication: "None for public postings",
    cost: "Free",
    storage: "Listing facts",
  },
  {
    id: "ashby",
    name: "Ashby Job Postings API",
    url: "https://api.ashbyhq.com/posting-api/job-board/{board}",
    accessMethod: "Documented board API, not used for aggregation",
    terms: "Ashby does not support tools that aggregate postings from the Job Postings API.",
    rateLimits: "Bound requests",
    authentication: "None for public boards",
    cost: "Free",
    storage: "Do not aggregate",
  },
  {
    id: "company_site",
    name: "Company websites, careers, and team pages",
    url: "Company-provided URLs",
    accessMethod: "Bounded fetch of a known company URL",
    terms: "Use only the company's own public pages. Treat page text as untrusted. Do not bypass blocks.",
    rateLimits: "One bounded request per lookup",
    authentication: "None for public pages",
    cost: "Free",
    storage: "Sourced names, roles, and URLs",
  },
  {
    id: "jobicy",
    name: "Jobicy",
    url: "https://jobicy.com/api/v2/remote-jobs",
    accessMethod: "Public JSON API",
    terms: "Credit Jobicy, keep Jobicy URLs, poll at most hourly.",
    rateLimits: "30 req/s/IP",
    authentication: "None",
    cost: "Free public API",
    storage: "Allowed with attribution",
  },
  {
    id: "remotive",
    name: "Remotive",
    url: "https://remotive.com/api/remote-jobs",
    accessMethod: "Public JSON API",
    terms: "Link back, mention Remotive, do not redistribute to third-party boards.",
    rateLimits: "Advises max 4x/day",
    authentication: "None",
    cost: "Free public API",
    storage: "Display with attribution",
  },
  {
    id: "fixture_catalog",
    name: "Fictional startup catalog",
    url: "fixtures/startups.example.json",
    accessMethod: "Local file",
    terms: "Committed fixtures only.",
    rateLimits: "None",
    authentication: "None",
    cost: "Free",
    storage: "Local SQLite",
  },
];

const defaultStatus: Record<string, { status: SourceCheckStatus; failureReason: string | null }> = {
  yc: { status: "restricted", failureReason: "YC terms prohibit scraping and data mining." },
  a16z: { status: "manual", failureReason: "No permitted live API; terms prohibit scrapers." },
  sequoia: { status: "manual", failureReason: "No documented public API." },
  accel: { status: "manual", failureReason: "No documented public API." },
  techstars: { status: "manual", failureReason: "Terms prohibit bots, scrapers, and data mining." },
  ashby: { status: "deferred", failureReason: "Ashby does not support aggregating Job Postings API data." },
  fixture_catalog: { status: "ok", failureReason: null },
};

export function recordSourceCheck(
  source: string,
  status: SourceCheckStatus,
  failureReason: string | null = null,
  databasePath = defaultRadarDatabasePath,
  now = new Date(),
): SourceCheck {
  const db = openRadarDatabase(databasePath);
  try {
    const checkedAt = now.toISOString();
    db.prepare(
      `INSERT INTO source_checks (source, status, failure_reason, checked_at)
       VALUES (?, ?, ?, ?)`,
    ).run(source, status, failureReason, checkedAt);
    return { source, status, failureReason, checkedAt };
  } finally {
    db.close();
  }
}

export function latestSourceChecks(databasePath = defaultRadarDatabasePath): Map<string, SourceCheck> {
  const db = openRadarDatabase(databasePath);
  try {
    const rows = db
      .prepare(
        `SELECT source, status, failure_reason, checked_at
         FROM source_checks
         WHERE id IN (SELECT MAX(id) FROM source_checks GROUP BY source)`,
      )
      .all() as Array<{
      source: string;
      status: string;
      failure_reason: string | null;
      checked_at: string;
    }>;
    return new Map(
      rows.map((row) => [
        row.source,
        {
          source: row.source,
          status: row.status as SourceCheckStatus,
          failureReason: row.failure_reason,
          checkedAt: row.checked_at,
        },
      ]),
    );
  } finally {
    db.close();
  }
}

export function listSourceRegistry(databasePath = defaultRadarDatabasePath): SourceRegistryEntry[] {
  const checks = latestSourceChecks(databasePath);
  return registry.map((entry) => {
    const check = checks.get(entry.id);
    const fallback = defaultStatus[entry.id];
    return {
      ...entry,
      lastCheck: check?.checkedAt ?? null,
      status: check?.status ?? fallback?.status ?? "unverified",
      failureReason: check?.failureReason ?? fallback?.failureReason ?? null,
    };
  });
}

export function listSourceFailures(databasePath = defaultRadarDatabasePath): SourceRegistryEntry[] {
  return listSourceRegistry(databasePath).filter(
    (entry) => entry.status === "error" || entry.status === "restricted",
  );
}
