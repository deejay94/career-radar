import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { JobDashboard, POSTING_WINDOW_HOURS, type JobStatusFilter, type StoredJob } from "./jobDashboard.js";
import { refreshDashboard } from "./discoverJobs.js";
import { listRecommendations, type Recommendation } from "./recommendations.js";
import { matchTitleFamily, titleFamilies } from "./titleFamilies.js";
import { seedRecommendations } from "./seedRecommendations.js";
import { recordActivity } from "./activity.js";
import { listReviewQueue } from "./reviewQueue.js";
import { linkRecommendationsToCompanies } from "./jobs.js";
import { listSourceFailures, listSourceRegistry } from "./sourceRegistry.js";

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST?.trim() || (process.env.RAILWAY_ENVIRONMENT ? "0.0.0.0" : "127.0.0.1");
seedRecommendations();
linkRecommendationsToCompanies();
const dashboard = new JobDashboard();

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (request.method === "GET" && url.pathname === "/health") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("ok");
      return;
    }
    if (request.method === "POST" && url.pathname === "/reset") {
      dashboard.resetReviewState();
      response.writeHead(303, { location: "/" });
      response.end();
      return;
    }
    const removed = url.pathname.match(/^\/jobs\/(\d+)\/delete$/);
    if (request.method === "POST" && removed) {
      await handleDelete(Number(removed[1]), request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/activity") {
      await handleActivity(request, response);
      return;
    }
    const applied = url.pathname.match(/^\/jobs\/(\d+)$/);
    if (request.method === "POST" && applied) {
      await handleApplied(Number(applied[1]), request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/") {
      await handleHome(url, response);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  } catch (error) {
    const message = error instanceof Error ? error.message : "The dashboard could not load.";
    response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    response.end(message);
  }
});

server.listen(port, host, () => {
  console.log(`Career Radar dashboard at http://${host}:${port}`);
});

async function handleHome(url: URL, response: ServerResponse): Promise<void> {
  let notice = "";
  if (url.searchParams.get("refresh") !== "0") {
    try {
      const result = await refreshDashboard(dashboard);
      notice = `Checked Jobicy and Remotive. ${result.added} new matching roles from the last ${POSTING_WINDOW_HOURS} hours. ${result.alreadyTracked} were already here.`;
      if (result.remotiveError) {
        notice = `${notice} ${result.remotiveError}`;
      }
    } catch (error) {
      notice = error instanceof Error ? error.message : "The job board could not be reached.";
    }
  }
  const addedOn = url.searchParams.get("added") || "";
  const status = parseStatus(url.searchParams.get("status"));
  const role = parseRole(url.searchParams.get("role"));
  const company = url.searchParams.get("company") || "";
  const source = url.searchParams.get("source") || "";
  const jobs = dashboard
    .list(addedOn || undefined, status, role)
    .filter((job) => matchesCompany(job.company, company) && matchesSource(job.source, source));
  const shortlist = visibleShortlist(status, role).filter(
    (item) =>
      matchesCompany(item.recommendation.company, company) &&
      matchesSource(item.recommendation.source, source),
  );
  const shortlistKeys = new Set(shortlist.map((item) => item.recommendation.jobKey));
  const fit = url.searchParams.get("fit") || "";
  const review = url.searchParams.get("review") || "";
  const leads = listReviewQueue().filter((lead) => {
    if (fit && lead.fit_category !== fit) {
      return false;
    }
    if (review && lead.review_status !== review) {
      return false;
    }
    if (!matchesCompany(lead.name, company)) {
      return false;
    }
    if (source && (lead.source ?? "") !== source) {
      return false;
    }
    return true;
  });
  const sourceFailures = listSourceFailures();
  const sources = sourceOptions(leads, shortlist, jobs);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(
    renderPage({
      notice,
      addedOn,
      status,
      role: role ?? "",
      fit,
      review,
      company,
      source,
      jobs: jobs.filter((job) => !shortlistKeys.has(job.jobKey)),
      shortlist,
      leads,
      sourceFailures,
      sources,
      sourceEntry: source ? listSourceRegistry().find((entry) => entry.id === source) ?? null : null,
      dates: dashboard.addedDates(),
    }),
  );
}

async function handleActivity(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const form = new URLSearchParams(await readBody(request));
  const companyId = Number(form.get("companyId"));
  recordActivity({
    companyId: Number.isInteger(companyId) && companyId > 0 ? companyId : undefined,
    kind: (form.get("kind") as "review" | "application" | "outreach") || "review",
    status: form.get("status") || "recorded",
    notes: form.get("notes") || undefined,
    followUpOn: form.get("followUpOn") || undefined,
  });
  response.writeHead(303, { location: "/?refresh=0" });
  response.end();
}

type ShortlistItem = {
  recommendation: Recommendation;
  job: StoredJob | null;
};

function visibleShortlist(status: JobStatusFilter, role?: string): ShortlistItem[] {
  return listRecommendations().flatMap((recommendation) => {
    const family = matchTitleFamily(recommendation.title);
    if (role && family !== role) {
      return [];
    }
    const job = dashboard.findByKey(recommendation.jobKey);
    if (job?.dismissed) {
      return [];
    }
    if (status === "applied" && job?.appliedAt == null) {
      return [];
    }
    if (status === "waiting" && job?.appliedAt != null) {
      return [];
    }
    return [{ recommendation, job: job && !job.dismissed ? job : null }];
  });
}

async function handleApplied(id: number, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const form = new URLSearchParams(await readBody(request));
  if (!Number.isInteger(id) || id < 1) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("Unknown job.");
    return;
  }
  dashboard.setApplied(id, form.get("applied") === "yes");
  redirectHome(form, response);
}

async function handleDelete(id: number, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const form = new URLSearchParams(await readBody(request));
  if (!Number.isInteger(id) || id < 1) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("Unknown job.");
    return;
  }
  dashboard.remove(id);
  redirectHome(form, response);
}

function redirectHome(form: URLSearchParams, response: ServerResponse): void {
  const query = new URLSearchParams();
  for (const key of ["added", "status", "role", "company", "source", "fit", "review"]) {
    const value = form.get(key);
    if (value) {
      query.set(key, value);
    }
  }
  query.set("refresh", "0");
  response.writeHead(303, { location: `/?${query.toString()}` });
  response.end();
}

function parseStatus(value: string | null): JobStatusFilter {
  if (value === "waiting" || value === "applied") {
    return value;
  }
  return "all";
}

function matchesCompany(name: string, company: string): boolean {
  return !company || name.toLowerCase().includes(company.toLowerCase());
}

function matchesSource(value: string, source: string): boolean {
  return !source || value === source;
}

function sourceOptions(
  leads: ReturnType<typeof listReviewQueue>,
  shortlist: ShortlistItem[],
  jobs: StoredJob[],
): Array<{ id: string; label: string }> {
  const labels = new Map(listSourceRegistry().map((entry) => [entry.id, entry.name]));
  labels.set("manual", "Manual");
  labels.set("legacy_recommendation", "Earlier recommendation");
  labels.set("fixture_catalog", "Fictional startup catalog");
  const ids = new Set<string>([
    ...labels.keys(),
    ...leads.map((lead) => lead.source).filter((value): value is string => Boolean(value)),
    ...shortlist.map((item) => item.recommendation.source),
    ...jobs.map((job) => job.source),
  ]);
  return [...ids]
    .map((id) => ({ id, label: labels.get(id) ?? sourceLabel(id) }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

function parseRole(value: string | null): string | undefined {
  if (!value) {
    return undefined;
  }
  return titleFamilies.some((family) => family.name === value) ? value : undefined;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function renderPage(input: {
  notice: string;
  addedOn: string;
  status: JobStatusFilter;
  role: string;
  fit: string;
  review: string;
  company: string;
  source: string;
  jobs: StoredJob[];
  shortlist: ShortlistItem[];
  leads: ReturnType<typeof listReviewQueue>;
  sourceFailures: ReturnType<typeof listSourceFailures>;
  sources: Array<{ id: string; label: string }>;
  sourceEntry: ReturnType<typeof listSourceRegistry>[number] | null;
  dates: string[];
}): string {
  const groups = titleFamilies
    .map((family) => ({
      name: family.name,
      jobs: input.jobs.filter((job) => job.titleFamily === family.name),
    }))
    .filter((group) => group.jobs.length > 0);
  const tracked = [
    ...input.jobs,
    ...input.shortlist.flatMap((item) => (item.job ? [item.job] : [])),
  ];
  const waiting = tracked.filter((job) => job.appliedAt === null).length;
  const applied = tracked.length - waiting;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Career Radar</title>
  <style>
    :root { color-scheme: light; --ink: #1c1915; --muted: #5e584f; --line: #e4dccf; --paper: #f7f3ec; --card: #fffdf9; --accent: #8a3d12; }
    * { box-sizing: border-box; }
    body { margin: 0; font: 16px/1.45 "Iowan Old Style", Palatino, Georgia, serif; color: var(--ink); background: var(--paper); }
    main { max-width: 920px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { font-size: 2rem; margin: 0 0 8px; letter-spacing: -0.03em; }
    h2 { font-size: 1.15rem; margin: 28px 0 10px; }
    p, li { color: var(--muted); }
    .toolbar, article { background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; padding: 14px; }
    form.filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; flex: 1; }
    form.reset { margin-left: auto; }
    label { display: grid; gap: 4px; font-size: 0.85rem; color: var(--muted); }
    select, button { font: inherit; color: var(--ink); }
    select, input[type="text"] { background: white; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; }
    button, .link, select, a { cursor: pointer; }
    button, .link { border: 0; background: var(--accent); color: white; border-radius: 999px; padding: 8px 14px; text-decoration: none; }
    button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--accent); }
    button.reset { font-size: 0.75rem; padding: 3px 8px; }
    button:disabled, .link[aria-busy="true"] { cursor: wait; opacity: 0.75; }
    .intro, .hint { max-width: 68ch; }
    .loading {
      display: none;
      position: sticky;
      top: 0;
      z-index: 2;
      margin: 0 0 12px;
      padding: 10px 14px;
      border-radius: 10px;
      background: #efe4d4;
      color: var(--ink);
    }
    body.is-loading .loading { display: block; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    article { padding: 16px 16px 12px; margin: 0 0 12px; }
    article h3 { margin: 0 0 4px; font-size: 1.15rem; }
    .meta { margin: 0 0 8px; }
    .notes { margin: 8px 0 0; padding-left: 18px; }
    .row { display: flex; justify-content: space-between; gap: 12px; align-items: start; }
    .applied { outline: 2px solid #c8d8c0; }
    .counts { margin-top: 14px; }
  </style>
</head>
<body>
  <main>
    <h1>Career Radar</h1>
    <p class="intro">Company leads are the startups and other companies being tracked, including networking leads with no confirmed opening. Shortlist is the smaller set of saved roles worth a closer look. Feed is every other matching role from the last 48 hours. Picking a source filters all three lists. Job-board roles show in Shortlist and Feed.</p>
    <div class="loading" id="loading" role="status" aria-live="polite">Loading…</div>
    ${input.notice ? `<p>${escapeHtml(input.notice)}</p>` : ""}
    <div class="toolbar">
    <form class="filters" method="get" action="/" id="filters">
      <input type="hidden" name="refresh" value="0">
      <label>Role
        <select name="role">
          <option value="">All roles</option>
          ${titleFamilies
            .map(
              (family) =>
                `<option value="${escapeHtml(family.name)}"${family.name === input.role ? " selected" : ""}>${escapeHtml(family.name)}</option>`,
            )
            .join("")}
        </select>
      </label>
      <label>Date added
        <select name="added">
          <option value="">All dates</option>
          ${input.dates
            .map(
              (date) =>
                `<option value="${escapeHtml(date)}"${date === input.addedOn ? " selected" : ""}>${escapeHtml(date)}</option>`,
            )
            .join("")}
        </select>
      </label>
      <label>Status
        <select name="status">
          ${["all", "waiting", "applied"]
            .map(
              (value) =>
                `<option value="${value}"${value === input.status ? " selected" : ""}>${labelStatus(value)}</option>`,
            )
            .join("")}
        </select>
      </label>
      <label>Company
        <input type="text" name="company" value="${escapeHtml(input.company)}" placeholder="Company name">
      </label>
      <label>Source
        <select name="source">
          <option value="">All sources</option>
          ${input.sources
            .map(
              (value) =>
                `<option value="${escapeHtml(value.id)}"${value.id === input.source ? " selected" : ""}>${escapeHtml(value.label)}</option>`,
            )
            .join("")}
        </select>
      </label>
      <label>Fit
        <select name="fit">
          <option value="">All fits</option>
          ${["strong", "potential", "low", "insufficient_evidence"]
            .map(
              (value) =>
                `<option value="${value}"${value === input.fit ? " selected" : ""}>${value.replaceAll("_", " ")}</option>`,
            )
            .join("")}
        </select>
      </label>
      <label>Review
        <select name="review">
          <option value="">All review states</option>
          ${["new", "shortlisted", "dismissed"]
            .map(
              (value) =>
                `<option value="${value}"${value === input.review ? " selected" : ""}>${value}</option>`,
            )
            .join("")}
        </select>
      </label>
      <button type="submit" id="filter-button">Filter</button>
      <a class="link" href="/" id="refresh-board">Refresh board</a>
    </form>
    <form class="reset" method="post" action="/reset">
      <button class="secondary reset" type="submit">Reset demo</button>
    </form>
    </div>
    <p class="hint">Role, date, status, company, and source filter the job lists. Fit and review filter company leads. Changing a dropdown applies the filter immediately.</p>
    <p class="counts">${input.shortlist.length} on the shortlist. ${input.jobs.length} more in the feed. ${waiting} waiting. ${applied} applied.</p>
    <section>
      <h2>Source checks</h2>
      ${
        input.sourceFailures.length === 0
          ? "<p>No source failures recorded. An empty lead list is not treated as a source failure.</p>"
          : `<ul class="notes">${input.sourceFailures
              .map(
                (failure) =>
                  `<li>${escapeHtml(failure.name)} · ${escapeHtml(failure.status)}${failure.lastCheck ? ` · ${escapeHtml(failure.lastCheck.slice(0, 10))}` : ""}${failure.failureReason ? ` · ${escapeHtml(failure.failureReason)}` : ""}</li>`,
              )
              .join("")}</ul>`
      }
    </section>
    <section>
      <h2>Company leads</h2>
      <p class="hint">These are companies, not the full job feed. A company can have jobs attached, or stay here as a networking lead.</p>
      ${
        input.leads.length === 0
          ? `<p>${escapeHtml(emptyLeadMessage(input.source, input.sourceEntry))}</p>`
          : input.leads.map((lead) => renderLead(lead)).join("")
      }
    </section>
    <section>
      <h2>Shortlist</h2>
      <p class="hint">Roles saved for review, with the fit and the gap.</p>
      ${
        input.shortlist.length === 0
          ? `<p>${escapeHtml(emptyJobMessage("shortlist", input.source, input.sourceEntry))}</p>`
          : input.shortlist.map((item) => renderShortlistItem(item, input)).join("")
      }
    </section>
    <section>
      <h2>Feed</h2>
      <p class="hint">Other matching roles from Jobicy and Remotive in the last 48 hours.</p>
    ${
      groups.length === 0
        ? `<p>${escapeHtml(emptyJobMessage("feed", input.source, input.sourceEntry))}</p>`
        : groups.map((group) => renderGroup(group.name, group.jobs, input)).join("")
    }
    </section>
  </main>
  <script>
    const loading = document.getElementById("loading");
    const filterForm = document.getElementById("filters");
    const filterButton = document.getElementById("filter-button");
    const refreshBoard = document.getElementById("refresh-board");
    function showLoading(message) {
      document.body.classList.add("is-loading");
      if (loading) loading.textContent = message;
      if (filterButton) {
        filterButton.disabled = true;
        filterButton.textContent = "Filtering…";
      }
    }
    if (filterForm) {
      filterForm.addEventListener("submit", () => showLoading("Applying filters…"));
      for (const field of filterForm.querySelectorAll("select")) {
        field.addEventListener("change", () => filterForm.requestSubmit());
      }
    }
    if (refreshBoard) {
      refreshBoard.addEventListener("click", () => {
        showLoading("Refreshing Jobicy and Remotive…");
        refreshBoard.setAttribute("aria-busy", "true");
      });
    }
  </script>
</body>
</html>`;
}

function emptyLeadMessage(
  source: string,
  sourceEntry: ReturnType<typeof listSourceRegistry>[number] | null,
): string {
  if (!source) {
    return "No company leads match these filters. Assign Startup Discovery a task in Paperclip, then refresh this page.";
  }
  if (sourceEntry?.status === "restricted" || sourceEntry?.status === "manual") {
    return `No company leads from ${sourceEntry.name}. That source is ${sourceEntry.status}, so Career Radar does not import its jobs automatically.`;
  }
  if (source === "jobicy" || source === "remotive") {
    return `No company leads from ${sourceEntry?.name ?? sourceLabel(source)}. Jobs from that board show in Shortlist and Feed.`;
  }
  return `No company leads from ${sourceEntry?.name ?? sourceLabel(source)}.`;
}

function emptyJobMessage(
  section: "shortlist" | "feed",
  source: string,
  sourceEntry: ReturnType<typeof listSourceRegistry>[number] | null,
): string {
  if (!source) {
    return section === "shortlist"
      ? "No recommendations match these filters. Assign Job Discovery a review in Paperclip, then refresh this page."
      : "No other roles match these filters. Refresh the board, or pick another date added.";
  }
  if (sourceEntry?.status === "restricted" || sourceEntry?.status === "manual" || sourceEntry?.status === "deferred") {
    return `No ${section} roles from ${sourceEntry.name}. That source is not imported automatically.`;
  }
  return `No ${section} roles from ${sourceEntry?.name ?? sourceLabel(source)}.`;
}

function payLabel(value: string | null): string {
  if (!value) {
    return "Pay unknown";
  }
  try {
    const parsed = JSON.parse(value) as { summary?: unknown };
    if (typeof parsed.summary === "string" && parsed.summary.trim().length > 0) {
      return parsed.summary.trim();
    }
  } catch {
    return value;
  }
  return value;
}

function renderLead(lead: ReturnType<typeof listReviewQueue>[number]): string {
  const jobs = lead.jobs as Array<{ title: string | null; canonical_url: string | null; compensation: string | null }>;
  const contacts = lead.contacts as Array<{ name: string; role: string | null; profile_url: string | null; business_email: string | null }>;
  const drafts = lead.drafts as Array<{ channel: string; body: string; review_status: string }>;
  const activities = lead.activities as Array<{ kind: string; status: string; created_at: string }>;
  return `<article>
        <div class="row">
          <div>
            <h3>${escapeHtml(String(lead.name))}</h3>
            <p class="meta">${escapeHtml(String(lead.leadKind))} lead · ${escapeHtml(String(lead.industry ?? "Industry unknown"))} · ${escapeHtml(String(lead.stage ?? "Stage unknown"))} · ${escapeHtml(lead.source ? sourceLabel(String(lead.source)) : "Source unknown")} · ${escapeHtml(String(lead.review_status))}</p>
          </div>
          ${lead.careers_url ? `<a href="${escapeHtml(String(lead.careers_url))}">Careers</a>` : ""}
        </div>
        <ul class="notes">
          <li>Fit: ${escapeHtml(String(lead.fit_category ?? "unassessed"))}. ${escapeHtml(String(lead.fit_rationale ?? ""))}</li>
          <li>Unknowns: ${escapeHtml(String(lead.unknowns ?? "None recorded."))}</li>
          <li>Last checked: ${escapeHtml(String(lead.last_checked_at ?? lead.updated_at).slice(0, 10))}</li>
          ${jobs.map((job) => `<li>Job: ${escapeHtml(job.title ?? "Untitled")} ${job.canonical_url ? `<a href="${escapeHtml(job.canonical_url)}">Open</a>` : ""} ${escapeHtml(payLabel(job.compensation))}</li>`).join("")}
          ${contacts.map((contact) => `<li>Contact: ${escapeHtml(contact.name)}${contact.role ? `, ${escapeHtml(contact.role)}` : ""}${contact.profile_url ? ` · <a href="${escapeHtml(contact.profile_url)}">Profile</a>` : ""}${contact.business_email ? ` · ${escapeHtml(contact.business_email)}` : " · Email unknown"}</li>`).join("")}
          ${activities[0] ? `<li>Last activity: ${escapeHtml(activities[0].kind)} · ${escapeHtml(activities[0].status)} · ${escapeHtml(activities[0].created_at.slice(0, 10))}</li>` : ""}
        </ul>
        ${drafts
          .map(
            (draft) => `<label>Draft (${escapeHtml(draft.channel)}, ${escapeHtml(draft.review_status)})
              <textarea readonly rows="4" style="width:100%">${escapeHtml(draft.body)}</textarea>
            </label>`,
          )
          .join("")}
        <form class="actions" method="post" action="/activity">
          <input type="hidden" name="companyId" value="${escapeHtml(String(lead.id))}">
          <input type="hidden" name="kind" value="outreach">
          <input type="hidden" name="status" value="sent_manually">
          <button class="secondary" type="submit">Record manual outreach</button>
        </form>
      </article>`;
}

function renderShortlistItem(
  item: ShortlistItem,
  filters: {
    addedOn: string;
    status: JobStatusFilter;
    role: string;
    company: string;
    source: string;
    fit: string;
    review: string;
  },
): string {
  const recommendation = item.recommendation;
  const job = item.job;
  const applied = job?.appliedAt != null;
  const hidden = hiddenFilters(filters);
  const actions = job
    ? `<div class="actions">
          <form method="post" action="/jobs/${job.id}">
            <input type="hidden" name="applied" value="${applied ? "no" : "yes"}">
            ${hidden}
            <button class="${applied ? "secondary" : ""}" type="submit">${applied ? "Mark waiting" : "Mark applied"}</button>
          </form>
          <form method="post" action="/jobs/${job.id}/delete">
            ${hidden}
            <button class="secondary" type="submit">Delete</button>
          </form>
        </div>`
    : "";
  return `<article class="${applied ? "applied" : ""}">
        <div class="row">
          <div>
            <h3>${escapeHtml(recommendation.title)}</h3>
            <p class="meta">${escapeHtml(recommendation.company)} · ${escapeHtml(recommendation.location || "Location not listed")} · ${escapeHtml(sourceLabel(recommendation.source))}</p>
          </div>
          <a href="${escapeHtml(recommendation.postingUrl)}">Open posting</a>
        </div>
        <ul class="notes">
          ${recommendation.reportedPay ? `<li>Pay ${escapeHtml(recommendation.reportedPay)}.</li>` : ""}
          <li>Fit: ${escapeHtml(recommendation.fit)}</li>
          <li>Gap: ${escapeHtml(recommendation.gaps)}</li>
          ${applied ? `<li>Applied ${escapeHtml(job!.appliedAt!.slice(0, 10))}.</li>` : ""}
        </ul>
        ${actions}
      </article>`;
}

function renderGroup(
  name: string,
  jobs: StoredJob[],
  filters: {
    addedOn: string;
    status: JobStatusFilter;
    role: string;
    company: string;
    source: string;
    fit: string;
    review: string;
  },
): string {
  return `<section><h2>${escapeHtml(name)}</h2>${jobs
    .map((job) => {
      const applied = job.appliedAt !== null;
      const hidden = hiddenFilters(filters);
      return `<article class="${applied ? "applied" : ""}">
        <div class="row">
          <div>
            <h3>${escapeHtml(job.title)}</h3>
            <p class="meta">${escapeHtml(job.company)} · ${escapeHtml(job.location || "Location not listed")} · ${escapeHtml(sourceLabel(job.source))}</p>
          </div>
          <a href="${escapeHtml(job.postingUrl)}">Open posting</a>
        </div>
        <ul class="notes">
          <li>Posted ${escapeHtml(formatWhen(job.postedAt))}.</li>
          ${job.reportedPay ? `<li>Pay ${escapeHtml(job.reportedPay)}.</li>` : ""}
          ${job.gap ? `<li>${escapeHtml(job.gap)}</li>` : ""}
          ${applied ? `<li>Applied ${escapeHtml(job.appliedAt!.slice(0, 10))}.</li>` : ""}
        </ul>
        <div class="actions">
          <form method="post" action="/jobs/${job.id}">
            <input type="hidden" name="applied" value="${applied ? "no" : "yes"}">
            ${hidden}
            <button class="${applied ? "secondary" : ""}" type="submit">${applied ? "Mark waiting" : "Mark applied"}</button>
          </form>
          <form method="post" action="/jobs/${job.id}/delete">
            ${hidden}
            <button class="secondary" type="submit">Delete</button>
          </form>
        </div>
      </article>`;
    })
    .join("")}</section>`;
}

function hiddenFilters(filters: {
  addedOn: string;
  status: JobStatusFilter;
  role: string;
  company: string;
  source: string;
  fit: string;
  review: string;
}): string {
  return `<input type="hidden" name="added" value="${escapeHtml(filters.addedOn)}">
          <input type="hidden" name="status" value="${escapeHtml(filters.status)}">
          <input type="hidden" name="role" value="${escapeHtml(filters.role)}">
          <input type="hidden" name="company" value="${escapeHtml(filters.company)}">
          <input type="hidden" name="source" value="${escapeHtml(filters.source)}">
          <input type="hidden" name="fit" value="${escapeHtml(filters.fit)}">
          <input type="hidden" name="review" value="${escapeHtml(filters.review)}">`;
}

function sourceLabel(source: string): string {
  if (source === "remotive") {
    return "Remotive";
  }
  if (source === "jobicy") {
    return "Jobicy";
  }
  if (source === "hackernews") {
    return "Hacker News Who's Hiring";
  }
  if (source === "manual") {
    return "Manual";
  }
  if (source === "legacy_recommendation") {
    return "Earlier recommendation";
  }
  return source;
}

function labelStatus(value: string): string {
  if (value === "waiting") {
    return "Waiting";
  }
  if (value === "applied") {
    return "Applied";
  }
  return "All";
}

function formatWhen(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
