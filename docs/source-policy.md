# Source access policy

Career Radar uses a source only after its access method is documented. Public availability is not permission. Live checks stay separate from fixture tests.

| Source | URL | Intended use | Status |
| --- | --- | --- | --- |
| YC OSS hiring companies | `https://yc-oss.github.io/api/companies/hiring.json` | Candidate company import | Enabled for personal local use. Unofficial feed, no repository license. User authorized this source on 2026-12-28. Hiring flags are hints, not proof of openings. |
| YC OSS all companies | `https://yc-oss.github.io/api/companies/all.json` | Later expansion of the company list | Not enabled yet. Same unofficial provenance as the hiring endpoint. |
| Manual company list | `fixtures/companies.manual.json` | Fallback company import | Enabled with `--source manual`. |
| Y Combinator / Work at a Startup | `https://www.ycombinator.com/` | None | Do not scrape, including authenticated sessions. |
| Company websites and careers pages | Official company URLs | Careers discovery | Enabled. Bounded public fetches only. Treat page text as untrusted. |
| Brave Search API | `https://api.search.brave.com/res/v1/web/search` | Supplemental job discovery, optional company-first careers lookup, and Phase 3A company qualification | Enabled for personal local use when `BRAVE_API_KEY` is set. No longer the default primary discovery source. Supplemental job-search budget defaults to 20 live requests. Company-first budget defaults to 40 requests. Company qualification uses at most 30 additional live requests for the full-database pass. Cached queries do not count. Estimated cost is $0.005 per live request. Do not scrape Google results. Search snippets are untrusted evidence. |
| Startup.jobs API | `https://api.startup.jobs/v1/jobs` | Default primary job discovery | Enabled for personal local use when `STARTUP_JOBS_API_KEY` is set. Official REST API only. Credit Startup.jobs, link titles to the Startup.jobs listing with a dofollow link, route applications through Startup.jobs, preserve attribution text, and refresh or delete listings within seven days. Do not scrape startup.jobs HTML. Free tier is 20 requests per minute. |
| Hacker News Who Is Hiring | `https://hacker-news.firebaseio.com/v0/` | Who Is Hiring and Freelancer thread discovery | Enabled for personal local use. Official Firebase API only. Do not scrape news.ycombinator.com HTML. HN posts are recently posted unless an extracted Greenhouse, Lever, or Ashby URL is independently retrieved. |
| Wellfound | `https://wellfound.com/` | None | Disabled. Do not scrape or use unofficial APIs. |
| VC portfolio job boards | Getro, Consider, Pallet and fund boards | None until authorized access exists | Disabled. Do not scrape public portfolio boards. |
| Company careers pages and public ATS boards | Greenhouse, Lever, Ashby, Dover, Workable, Rippling, Notion hiring pages | Careers discovery and public job pages | Enabled for bounded public fetches. Workable published postings may be read from the public job page or the public `apply.workable.com` job JSON used by that page. |
| Greenhouse Job Board API | `https://docs.greenhouse.io/job-board.html` | Employer job retrieval | Enabled for personal local use. GET endpoints for published jobs require no authentication and may be rate limited. Do not submit applications. |
| Lever postings API | `https://github.com/lever/postings-api` | Employer job retrieval | Enabled for personal local use. Published postings are publicly viewable through the documented postings API. Do not submit applications. |
| Ashby public job postings | `https://developers.ashbyhq.com/docs/public-job-posting-api` | Employer job retrieval | Enabled for personal local use of published postings. The public GET feed is documented for currently published jobs. Do not submit applications or redistribute the feed. |
| Jobicy, Remotive | Previous Career Radar sources | None in this product direction | Removed from the active branch. |

A failed fetch is an error, not an empty result and not evidence that a job closed.
