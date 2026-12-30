import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { isApplicationStatus, setApplicationStatus } from "./applicationState.js";
import {
  loadDashboardSnapshot,
  parseDashboardTab,
  parseDashboardView,
  type DashboardCard,
  type DashboardSnapshot,
  type DashboardTab,
} from "./dashboardData.js";
import { openDatabase } from "./db.js";

const DEFAULT_PORT = 8787;

export function startDashboard(port = dashboardPort()): ReturnType<typeof createServer> {
  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Career Radar dashboard at http://127.0.0.1:${port}`);
  });
  return server;
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    send(response, 200, "text/plain; charset=utf-8", "ok");
    return;
  }
  if (request.method === "POST" && url.pathname === "/status") {
    await handleStatusUpdate(request, response);
    return;
  }
  if (request.method !== "GET") {
    send(response, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  if (url.pathname === "/api/jobs") {
    try {
      const snapshot = loadSnapshotFromUrl(url);
      send(response, 200, "application/json; charset=utf-8", JSON.stringify(snapshot));
    } catch (error) {
      send(response, 500, "application/json; charset=utf-8", JSON.stringify({ error: errorMessage(error) }));
    }
    return;
  }
  if (url.pathname !== "/") {
    send(response, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }

  try {
    send(response, 200, "text/html; charset=utf-8", renderPage(loadSnapshotFromUrl(url)));
  } catch (error) {
    send(response, 500, "text/html; charset=utf-8", renderError(errorMessage(error)));
  }
}

function loadSnapshotFromUrl(url: URL): DashboardSnapshot {
  const db = openDatabase();
  try {
    return loadDashboardSnapshot(db, {
      tab: parseDashboardTab(url.searchParams.get("tab")),
      view: parseDashboardView(url.searchParams.get("view")),
      employmentType: url.searchParams.get("employment") ?? "",
      workplace: url.searchParams.get("workplace") ?? "",
    });
  } finally {
    db.close();
  }
}

async function handleStatusUpdate(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readBody(request);
  const params = new URLSearchParams(body);
  const jobId = Number(params.get("jobId"));
  const status = params.get("status") ?? "";
  const redirect = params.get("redirect") || "/";
  if (!Number.isInteger(jobId) || jobId <= 0 || !isApplicationStatus(status)) {
    send(response, 400, "text/plain; charset=utf-8", "Invalid status update");
    return;
  }
  const db = openDatabase();
  try {
    setApplicationStatus(db, jobId, status);
  } catch (error) {
    send(response, 400, "text/plain; charset=utf-8", errorMessage(error));
    return;
  } finally {
    db.close();
  }
  response.writeHead(303, { Location: redirect.startsWith("/") ? redirect : "/" });
  response.end();
}

function renderPage(snapshot: DashboardSnapshot): string {
  const query = currentQuery(snapshot);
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
    main { max-width: 1040px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { font-size: 2rem; margin: 0 0 8px; letter-spacing: -0.03em; }
    p { color: var(--muted); }
    .stats, .toolbar, article, form.filters { background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; padding: 16px; margin: 20px 0; }
    .stats strong { display: block; font-size: 1.4rem; color: var(--ink); }
    .toolbar, form.filters { display: flex; flex-wrap: wrap; gap: 10px; padding: 12px; margin-bottom: 18px; align-items: center; }
    a.tab, button, select { color: var(--ink); text-decoration: none; border: 1px solid var(--line); border-radius: 999px; padding: 6px 12px; background: white; font: inherit; }
    a.tab[aria-current="page"] { background: var(--accent); border-color: var(--accent); color: white; }
    article { padding: 16px 18px; margin: 0 0 12px; }
    h2 { font-size: 1.15rem; margin: 0 0 6px; }
    .meta { display: flex; flex-wrap: wrap; gap: 8px 14px; color: var(--muted); font-size: 0.95rem; }
    .flags { margin-top: 8px; color: var(--muted); font-size: 0.9rem; }
    a.apply { color: var(--accent); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .actions form { margin: 0; }
  </style>
</head>
<body>
  <main>
    <h1>Career Radar</h1>
    <p>Phase 4A dashboard. Ranked opportunities from stored evaluations. Target Startups and outreach tracking come later.</p>
    ${snapshot.startupJobsAttribution ? `<p>${escapeHtml(snapshot.startupJobsAttribution)} Job titles link to the original Startup Jobs page, and applications go through Startup Jobs.</p>` : ""}
    <section class="stats">
      <div><strong>${snapshot.counts.openJobs}</strong> open jobs</div>
      <div><strong>${snapshot.counts.evaluated}</strong> evaluated opportunities</div>
      <div><strong>${snapshot.counts.tabMatches}</strong> ${escapeHtml(tabLabel(snapshot.tab))} matches</div>
      <div><strong>${snapshot.counts.saved}</strong> saved</div>
      <div><strong>${snapshot.counts.applied}</strong> applied</div>
    </section>
    <p>Last refresh: ${escapeHtml(snapshot.lastRefresh ?? "unknown")}. Last run: ${escapeHtml(snapshot.lastRunStatus ?? "none")}.</p>
    ${snapshot.lastRunErrors.length > 0 ? `<p>Partial failures: ${escapeHtml(snapshot.lastRunErrors.join("; "))}</p>` : ""}
    <nav class="toolbar">
      ${tabLink("fde", "FDE", snapshot, query)}
      ${tabLink("product", "Product Engineer", snapshot, query)}
      ${tabLink("ai", "AI Experience", snapshot, query)}
      ${viewLink("saved", "Saved", snapshot, query)}
      ${viewLink("applied", "Applied", snapshot, query)}
      ${viewLink("all", "All evaluated", snapshot, query)}
    </nav>
    <form class="filters" method="get" action="/">
      <input type="hidden" name="tab" value="${escapeHtml(snapshot.tab)}">
      <input type="hidden" name="view" value="${escapeHtml(snapshot.view)}">
      <label>Employment
        <select name="employment">
          ${option("", "Any", snapshot.employmentType)}
          ${option("full-time", "Full-time", snapshot.employmentType)}
          ${option("contract", "Contract", snapshot.employmentType)}
          ${option("internship", "Internship", snapshot.employmentType)}
          ${option("part-time", "Part-time", snapshot.employmentType)}
        </select>
      </label>
      <label>Workplace
        <select name="workplace">
          ${option("", "Any", snapshot.workplace)}
          ${option("remote", "Remote", snapshot.workplace)}
          ${option("hybrid", "Hybrid", snapshot.workplace)}
          ${option("onsite", "On-site", snapshot.workplace)}
        </select>
      </label>
      <button type="submit">Filter</button>
    </form>
    ${snapshot.cards.length === 0 ? emptyState(snapshot) : snapshot.cards.map((card) => renderCard(card, query)).join("\n")}
  </main>
</body>
</html>`;
}

function renderCard(card: DashboardCard, query: string): string {
  const title = card.fromStartupJobs
    ? `<a href="${escapeHtml(card.applicationUrl)}">${escapeHtml(card.title)}</a>`
    : escapeHtml(card.title);
  const applyRel = card.fromStartupJobs ? "" : ' rel="noreferrer"';
  const yc = card.ycAffiliation === "confirmed" ? `YC confirmed${card.ycBatch ? ` · ${card.ycBatch}` : ""}` : `YC ${card.ycAffiliation}`;
  return `<article>
    <h2>${title}</h2>
    <div class="meta">
      <span>${escapeHtml(card.companyName)}</span>
      <span>${escapeHtml(card.companyQualification)}</span>
      <span>${escapeHtml(card.location ?? "location unknown")}</span>
      <span>${escapeHtml(card.employmentType)}</span>
      <span>${escapeHtml(card.workplace)}</span>
      <span>${escapeHtml(card.salary)}</span>
      <span>${escapeHtml(yc)}</span>
      <span>first seen ${escapeHtml(card.firstSeen)}</span>
      <span>status ${escapeHtml(card.applicationStatus)}</span>
    </div>
    <div class="meta">
      <span>fit ${scoreLabel(card.candidateFit)}</span>
      <span>FDE ${scoreLabel(card.fdeAlignment)}</span>
      <span>product ${scoreLabel(card.productAlignment)}</span>
      <span>AI ${scoreLabel(card.aiAlignment)}</span>
    </div>
    <p>${escapeHtml(card.reasonToApply)}</p>
    <div class="flags">Gaps: ${escapeHtml(card.gaps.join("; ") || "none recorded")}</div>
    <div class="flags">Eligibility: ${escapeHtml(card.eligibilityFlags.join("; "))}</div>
    ${card.attribution ? `<p>${escapeHtml(card.attribution)}</p>` : ""}
    <p><a class="apply" href="${escapeHtml(card.applicationUrl)}"${applyRel}>Open application</a></p>
    <div class="actions">
      ${statusForm(card.jobId, "saved", "Save", query)}
      ${statusForm(card.jobId, "applied", "Mark applied", query)}
      ${statusForm(card.jobId, "dismissed", "Dismiss", query)}
      ${statusForm(card.jobId, "new", "Reset", query)}
    </div>
  </article>`;
}

function statusForm(jobId: number, status: string, label: string, query: string): string {
  return `<form method="post" action="/status">
    <input type="hidden" name="jobId" value="${jobId}">
    <input type="hidden" name="status" value="${escapeHtml(status)}">
    <input type="hidden" name="redirect" value="/${escapeHtml(query)}">
    <button type="submit">${escapeHtml(label)}</button>
  </form>`;
}

function tabLink(tab: DashboardTab, label: string, snapshot: DashboardSnapshot, query: string): string {
  const current = snapshot.view === "tab" && snapshot.tab === tab ? ' aria-current="page"' : "";
  return `<a class="tab" href="/?tab=${tab}"${current}>${escapeHtml(label)}</a>`;
}

function viewLink(view: string, label: string, snapshot: DashboardSnapshot, query: string): string {
  const current = snapshot.view === view ? ' aria-current="page"' : "";
  return `<a class="tab" href="/?tab=${snapshot.tab}&view=${view}"${current}>${escapeHtml(label)}</a>`;
}

function currentQuery(snapshot: DashboardSnapshot): string {
  const params = new URLSearchParams();
  params.set("tab", snapshot.tab);
  if (snapshot.view !== "tab") {
    params.set("view", snapshot.view);
  }
  if (snapshot.employmentType) {
    params.set("employment", snapshot.employmentType);
  }
  if (snapshot.workplace) {
    params.set("workplace", snapshot.workplace);
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

function emptyState(snapshot: DashboardSnapshot): string {
  if (snapshot.counts.evaluated === 0) {
    return "<p>No stored evaluations yet. Run <code>pnpm evaluate</code> first.</p>";
  }
  return "<p>No opportunities match this view. Try another tab or clear the filters.</p>";
}

function renderError(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Career Radar</title></head>
<body>
  <main>
    <h1>Career Radar</h1>
    <p>The dashboard could not load stored evaluations.</p>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function tabLabel(tab: DashboardTab): string {
  if (tab === "product") {
    return "Product Engineer";
  }
  if (tab === "ai") {
    return "AI Experience";
  }
  return "FDE";
}

function option(value: string, label: string, selected: string): string {
  return `<option value="${escapeHtml(value)}"${selected === value ? " selected" : ""}>${escapeHtml(label)}</option>`;
}

function scoreLabel(value: number | null): string {
  return value == null ? "unknown" : String(value);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function send(response: ServerResponse, status: number, contentType: string, body: string): void {
  response.writeHead(status, { "content-type": contentType });
  response.end(body);
}

function dashboardPort(): number {
  const parsed = Number(process.env.PORT ?? DEFAULT_PORT);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PORT;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown dashboard error";
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  startDashboard();
}
