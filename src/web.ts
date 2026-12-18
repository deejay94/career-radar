import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { JobDashboard, POSTING_WINDOW_HOURS, type JobStatusFilter, type StoredJob } from "./jobDashboard.js";
import { refreshDashboard } from "./discoverJobs.js";
import { listRecommendations, type Recommendation } from "./recommendations.js";
import { matchTitleFamily, titleFamilies } from "./titleFamilies.js";
import { seedRecommendations } from "./seedRecommendations.js";

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST?.trim() || (process.env.RAILWAY_ENVIRONMENT ? "0.0.0.0" : "127.0.0.1");
seedRecommendations();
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
  const jobs = dashboard.list(addedOn || undefined, status, role);
  const shortlist = visibleShortlist(status, role);
  const shortlistKeys = new Set(shortlist.map((item) => item.recommendation.jobKey));
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(
    renderPage({
      notice,
      addedOn,
      status,
      role: role ?? "",
      jobs: jobs.filter((job) => !shortlistKeys.has(job.jobKey)),
      shortlist,
      dates: dashboard.addedDates(),
    }),
  );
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
  for (const key of ["added", "status", "role"]) {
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
  jobs: StoredJob[];
  shortlist: ShortlistItem[];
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
    select { background: white; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; }
    button, .link { border: 0; background: var(--accent); color: white; border-radius: 999px; padding: 8px 14px; text-decoration: none; }
    button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--accent); }
    button.reset { font-size: 0.75rem; padding: 3px 8px; }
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
    ${input.notice ? `<p>${escapeHtml(input.notice)}</p>` : ""}
    <div class="toolbar">
    <form class="filters" method="get" action="/">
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
      <button type="submit">Filter</button>
      <a class="link" href="/">Refresh board</a>
    </form>
    <form class="reset" method="post" action="/reset">
      <button class="secondary reset" type="submit">Reset demo</button>
    </form>
    </div>
    <p class="counts">${input.shortlist.length} on the shortlist. ${input.jobs.length} more in the feed. ${waiting} waiting. ${applied} applied.</p>
    <section>
      <h2>Shortlist</h2>
      ${
        input.shortlist.length === 0
          ? "<p>No recommendations yet. Assign Job Discovery a review in Paperclip, then refresh this page.</p>"
          : input.shortlist.map((item) => renderShortlistItem(item, input)).join("")
      }
    </section>
    <section>
      <h2>Feed</h2>
    ${
      groups.length === 0
        ? "<p>No other roles match these filters. Refresh the board, or pick another date added.</p>"
        : groups.map((group) => renderGroup(group.name, group.jobs, input)).join("")
    }
    </section>
  </main>
</body>
</html>`;
}

function renderShortlistItem(
  item: ShortlistItem,
  filters: { addedOn: string; status: JobStatusFilter; role: string },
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
  filters: { addedOn: string; status: JobStatusFilter; role: string },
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

function hiddenFilters(filters: { addedOn: string; status: JobStatusFilter; role: string }): string {
  return `<input type="hidden" name="added" value="${escapeHtml(filters.addedOn)}">
          <input type="hidden" name="status" value="${escapeHtml(filters.status)}">
          <input type="hidden" name="role" value="${escapeHtml(filters.role)}">`;
}

function sourceLabel(source: string): string {
  if (source === "remotive") {
    return "Remotive";
  }
  if (source === "jobicy") {
    return "Jobicy";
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
