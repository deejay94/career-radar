# Career Radar

Career Radar finds job opportunities at small and early-stage startups and ranks them for Forward Deployed Engineer, Product Engineer, and practical AI engineering work. The product requirements are in [`Career-Radar-PRD.md`](Career-Radar-PRD.md).

This repository is at Phase 2C. Discovery is multi-source, startup-focused, and job-first. Startup.jobs is the default primary source through its official REST API. Hacker News Who Is Hiring and Freelancer threads are read through the official Firebase API. Brave Search is supplemental. Permitted Greenhouse, Lever, and Ashby feeds still supply complete descriptions when a board URL is known. Company-first import and careers discovery remain available as an optional secondary source and do not run by default. Wellfound automation stays disabled. The earlier implementation is preserved on local branch `archive/pre-yc-reset-2026-12-28`.

## What works now

| Path | Role |
| --- | --- |
| `src/ycOss.ts` | Fetches and validates the YC OSS hiring list |
| `src/importCompanies.ts` | Validates and imports companies into SQLite |
| `src/discoverCareers.ts` | Finds careers pages and detects Greenhouse, Lever, Ashby, Dover, Workable, Rippling, or Notion boards |
| `src/searchApi.ts` | Brave Search fallback for unresolved companies |
| `src/cli.ts` | Runs job-first discovery by default and company-first discovery on request |
| `src/jobDiscovery.ts` | Supplemental Brave Search discovery, retrieval, normalization, and persistence |
| `src/startupJobs.ts` | Official Startup.jobs REST API client |
| `src/startupJobsDiscovery.ts` | Default Startup.jobs job discovery, refresh, and seven-day deletion |
| `src/hnApi.ts` | Official Hacker News Firebase API client |
| `src/hnDiscovery.ts` | Who Is Hiring and Freelancer thread discovery |
| `src/retrieveJob.ts` | Retrieves complete postings from Greenhouse, Lever, Ashby, or public job pages |
| `src/db.ts` | SQLite store at `data/career-radar.sqlite` |
| `fixtures/companies.manual.json` | Manual fallback sample |
| `src/getCandidateProfile.ts` | Reads and validates the local candidate profile |
| `src/greenhouseJobs.ts` | Greenhouse board adapter |
| `src/leverJobs.ts` | Lever postings adapter |
| `src/ashbyJobs.ts` | Ashby public job posting adapter |

Scoring, the dashboard, MCP tools, and Paperclip agents are later phases.

## Run it

You need Node.js 22 or later and pnpm.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm jobs
```

`pnpm jobs` runs Startup.jobs discovery, then Hacker News discovery, stores listings, and refreshes or deletes Startup.jobs content within seven days. Repeat runs deduplicate jobs and do not close a posting after a failed fetch. Copy `.env.example` to `.env` and set `STARTUP_JOBS_API_KEY`. Create a free key at [startup.jobs/account/api_keys](https://startup.jobs/account/api_keys). Search criteria and budgets stay configurable through environment variables.

Hacker News can also run on its own:

```bash
pnpm hn
```

Brave Search remains available as a supplemental source:

```bash
pnpm jobs -- --brave
pnpm job-search
pnpm job-search -- --from-cache
```

Company-first discovery is optional:

```bash
pnpm discover -- --source yc-oss --limit 20 --refresh
pnpm discover -- --source yc-oss --offset 20 --limit 30 --refresh
pnpm discover -- --source manual --companies fixtures/companies.manual.json --limit 15
```

## Data that stays local

Git keeps the fictional profile and the manual company sample. It does not keep:

- `data/*.sqlite` and `data/backups/`
- a real `profile.json`
- credentials, `.env` files, or machine-local config

The previous `data/jobs.sqlite`, `data/recommendations.sqlite`, and `data/radar.sqlite` files were left in place.

## Source access

See [`docs/source-policy.md`](docs/source-policy.md). Career Radar does not scrape Y Combinator, Work at a Startup, Wellfound, Hacker News HTML, or Startup.jobs HTML. Startup.jobs listings credit Startup Jobs, link titles to the Startup Jobs page, and send applications through Startup Jobs. Hacker News jobs keep a link to the original comment.
