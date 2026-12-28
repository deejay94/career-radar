import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { openDatabase } from "./db.js";
import { jobHasCompleteDescription, listJobs, type StoredJob } from "./persistJobs.js";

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
  if (request.method !== "GET") {
    send(response, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  if (url.pathname === "/health") {
    send(response, 200, "text/plain; charset=utf-8", "ok");
    return;
  }
  if (url.pathname === "/api/jobs") {
    const jobs = loadJobs();
    send(response, 200, "application/json; charset=utf-8", JSON.stringify({ jobs }));
    return;
  }
  if (url.pathname !== "/") {
    send(response, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }

  const filter = url.searchParams.get("view") === "matching" ? "matching" : "open";
  send(response, 200, "text/html; charset=utf-8", renderPage(loadJobs(), filter));
}

function loadJobs(): StoredJob[] {
  const db = openDatabase();
  try {
    return listJobs(db);
  } finally {
    db.close();
  }
}

function renderPage(jobs: StoredJob[], filter: "open" | "matching"): string {
  const openJobs = jobs.filter((job) => job.postingStatus === "open");
  const matchingJobs = openJobs.filter(
    (job) => job.locationEligibility === "meets" && job.employmentEligibility === "meets",
  );
  const visible = filter === "matching" ? matchingJobs : openJobs;
  const complete = openJobs.filter(jobHasCompleteDescription).length;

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
    main { max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { font-size: 2rem; margin: 0 0 8px; letter-spacing: -0.03em; }
    p { color: var(--muted); }
    .stats, .toolbar, article { background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; padding: 16px; margin: 20px 0; }
    .stats strong { display: block; font-size: 1.4rem; color: var(--ink); }
    .toolbar { display: flex; gap: 10px; padding: 12px; margin-bottom: 18px; }
    a.tab { color: var(--ink); text-decoration: none; border: 1px solid var(--line); border-radius: 999px; padding: 6px 12px; }
    a.tab[aria-current="page"] { background: var(--accent); border-color: var(--accent); color: white; }
    article { padding: 16px 18px; margin: 0 0 12px; }
    h2 { font-size: 1.15rem; margin: 0 0 6px; }
    .meta { display: flex; flex-wrap: wrap; gap: 8px 14px; color: var(--muted); font-size: 0.95rem; }
    .flags { margin-top: 8px; color: var(--muted); font-size: 0.9rem; }
    a.apply { color: var(--accent); }
    details { margin-top: 10px; }
    summary { cursor: pointer; color: var(--accent); }
    pre { white-space: pre-wrap; font: 14px/1.45 ui-sans-serif, system-ui, sans-serif; color: var(--ink); }
  </style>
</head>
<body>
  <main>
    <h1>Career Radar</h1>
    <p>Phase 2 job-first discovery. These are stored postings, with complete descriptions and eligibility flags. Scoring and ranking come later.</p>
    ${openJobs.some((job) => job.discoverySource === "startup-jobs")
      ? `<p>Some listings are sourced from <a href="https://startup.jobs">Startup Jobs</a>. Job titles link to the original Startup Jobs page, and applications go through Startup Jobs.</p>`
      : ""}
    <section class="stats">
      <div><strong>${openJobs.length}</strong> open jobs</div>
      <div><strong>${complete}</strong> complete descriptions</div>
      <div><strong>${matchingJobs.length}</strong> match location and employment</div>
    </section>
    <nav class="toolbar">
      <a class="tab" href="/" ${filter === "open" ? 'aria-current="page"' : ""}>Open jobs</a>
      <a class="tab" href="/?view=matching" ${filter === "matching" ? 'aria-current="page"' : ""}>Matching criteria</a>
    </nav>
    ${visible.length === 0 ? "<p>No jobs stored yet. Run <code>pnpm jobs</code> first.</p>" : visible.map(renderJob).join("\n")}
  </main>
</body>
</html>`;
}

function renderJob(job: StoredJob): string {
  const salary = job.salaryText ?? (job.salaryMin != null || job.salaryMax != null
    ? `${job.salaryCurrency ?? "USD"} ${job.salaryMin ?? "?"}-${job.salaryMax ?? "?"}`
    : "salary unknown");
  const yc = job.ycAffiliation === "confirmed"
    ? `YC confirmed${job.ycBatch ? ` · ${job.ycBatch}` : ""}`
    : `YC ${job.ycAffiliation}`;
  const fromStartupJobs = job.discoverySource === "startup-jobs" || job.provider === "startup-jobs";
  const title = fromStartupJobs
    ? `<a href="${escapeHtml(job.applicationUrl)}">${escapeHtml(job.title)}</a>`
    : escapeHtml(job.title);
  const applyRel = fromStartupJobs ? "" : ' rel="noreferrer"';
  const source = fromStartupJobs
    ? `<p>Source: <a href="https://startup.jobs">Startup Jobs</a>. ${escapeHtml(job.attribution ?? "Applications go through the Startup Jobs listing.")}</p>`
    : "";
  return `<article>
    <h2>${title}</h2>
    <div class="meta">
      <span>${escapeHtml(job.companyName)}</span>
      <span>${escapeHtml(job.location ?? "location unknown")}</span>
      <span>${escapeHtml(job.employmentType)}</span>
      <span>${escapeHtml(job.remoteEligibility)}</span>
      <span>${escapeHtml(salary)}</span>
      <span>${escapeHtml(yc)}</span>
      <span>${escapeHtml(job.companyStage ?? "stage unknown")}</span>
    </div>
    <div class="flags">Posting ${escapeHtml(job.postingStatus)} · location ${escapeHtml(job.locationEligibility)} · employment ${escapeHtml(job.employmentEligibility)}</div>
    ${source}
    <p><a class="apply" href="${escapeHtml(job.applicationUrl)}"${applyRel}>Open application</a></p>
    <details>
      <summary>Description</summary>
      <pre>${escapeHtml(job.description ?? "No description stored.")}</pre>
    </details>
  </article>`;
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

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  startDashboard();
}
