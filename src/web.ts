import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getCandidateProfile } from "./getCandidateProfile.js";
import { JobDashboard, POSTING_WINDOW_HOURS, type JobStatusFilter, type StoredJob } from "./jobDashboard.js";
import { refreshDashboard } from "./discoverJobs.js";
import { titleFamilies } from "./titleFamilies.js";

const port = Number(process.env.PORT ?? 8787);
const dashboard = new JobDashboard();

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (request.method === "POST" && url.pathname.startsWith("/jobs/")) {
      await handleApplied(url, request, response);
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

server.listen(port, "127.0.0.1", () => {
  console.log(`Career Radar dashboard at http://127.0.0.1:${port}`);
});

async function handleHome(url: URL, response: ServerResponse): Promise<void> {
  let notice = "";
  if (url.searchParams.get("refresh") !== "0") {
    try {
      const result = await refreshDashboard(dashboard);
      notice = `Checked Jobicy. ${result.added} new matching roles from the last ${POSTING_WINDOW_HOURS} hours. ${result.alreadyTracked} were already here.`;
    } catch (error) {
      notice = error instanceof Error ? error.message : "The job board could not be reached.";
    }
  }
  const addedOn = url.searchParams.get("added") || "";
  const status = parseStatus(url.searchParams.get("status"));
  const jobs = dashboard.list(addedOn || undefined, status);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(renderPage({ notice, addedOn, status, jobs, dates: dashboard.addedDates() }));
}

async function handleApplied(url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const id = Number(url.pathname.slice("/jobs/".length));
  const form = new URLSearchParams(await readBody(request));
  if (!Number.isInteger(id) || id < 1) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("Unknown job.");
    return;
  }
  dashboard.setApplied(id, form.get("applied") === "yes");
  const query = new URLSearchParams();
  const added = form.get("added");
  const status = form.get("status");
  if (added) {
    query.set("added", added);
  }
  if (status) {
    query.set("status", status);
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
  jobs: StoredJob[];
  dates: string[];
}): string {
  const profile = getCandidateProfile();
  const groups = titleFamilies
    .map((family) => ({
      name: family.name,
      jobs: input.jobs.filter((job) => job.titleFamily === family.name),
    }))
    .filter((group) => group.jobs.length > 0);
  const waiting = input.jobs.filter((job) => job.appliedAt === null).length;
  const applied = input.jobs.length - waiting;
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
    .lede { max-width: 62ch; }
    form.filters, article { background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
    form.filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; padding: 14px; }
    label { display: grid; gap: 4px; font-size: 0.85rem; color: var(--muted); }
    select, button { font: inherit; color: var(--ink); }
    select { background: white; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; }
    button, .link { border: 0; background: var(--accent); color: white; border-radius: 999px; padding: 8px 14px; text-decoration: none; }
    button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--accent); }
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
    <p class="lede">Roles from the last ${POSTING_WINDOW_HOURS} hours on Jobicy, grouped by the titles you are watching. Developer Advocate includes Technical Evangelist. Date added is the day a role first landed here.</p>
    <p>Watching ${escapeHtml(profile.targetRoles.join(", "))}. Prefer ${escapeHtml(profile.preferences.location)}.</p>
    ${input.notice ? `<p>${escapeHtml(input.notice)}</p>` : ""}
    <form class="filters" method="get" action="/">
      <input type="hidden" name="refresh" value="0">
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
    <p class="counts">${input.jobs.length} shown. ${waiting} waiting. ${applied} applied.</p>
    ${
      groups.length === 0
        ? "<p>No roles match these filters. Refresh the board, or pick another date added.</p>"
        : groups.map((group) => renderGroup(group.name, group.jobs, input.addedOn, input.status)).join("")
    }
  </main>
</body>
</html>`;
}

function renderGroup(name: string, jobs: StoredJob[], addedOn: string, status: JobStatusFilter): string {
  return `<section><h2>${escapeHtml(name)}</h2>${jobs
    .map((job) => {
      const applied = job.appliedAt !== null;
      return `<article class="${applied ? "applied" : ""}">
        <div class="row">
          <div>
            <h3>${escapeHtml(job.title)}</h3>
            <p class="meta">${escapeHtml(job.company)} · ${escapeHtml(job.location || "Location not listed")}</p>
          </div>
          <a href="${escapeHtml(job.postingUrl)}">Open posting</a>
        </div>
        <ul class="notes">
          <li>Posted ${escapeHtml(formatWhen(job.postedAt))}. Added ${escapeHtml(job.addedAt.slice(0, 10))}.</li>
          <li>${escapeHtml(job.evidence)}</li>
          <li>${escapeHtml(job.gap)}</li>
          ${applied ? `<li>Applied ${escapeHtml(job.appliedAt!.slice(0, 10))}.</li>` : ""}
        </ul>
        <form method="post" action="/jobs/${job.id}">
          <input type="hidden" name="applied" value="${applied ? "no" : "yes"}">
          <input type="hidden" name="added" value="${escapeHtml(addedOn)}">
          <input type="hidden" name="status" value="${escapeHtml(status)}">
          <button class="${applied ? "secondary" : ""}" type="submit">${applied ? "Mark waiting" : "Mark applied"}</button>
        </form>
      </article>`;
    })
    .join("")}</section>`;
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
