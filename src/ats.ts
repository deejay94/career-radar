export type AtsProvider =
  | "greenhouse"
  | "lever"
  | "ashby"
  | "dover"
  | "workable"
  | "rippling"
  | "notion";

export type AtsMatch = {
  provider: AtsProvider;
  boardId: string;
  careersUrl: string;
};

const GREENHOUSE_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
  "boards.eu.greenhouse.io",
]);

const ATS_URL_PATTERN =
  /https?:\/\/(?:boards(?:\.eu)?\.greenhouse\.io|job-boards\.greenhouse\.io|jobs\.lever\.co|jobs\.ashbyhq\.com|jobs\.dover\.com|app\.dover\.com|apply\.workable\.com|jobs\.workable\.com|ats\.rippling\.com|[a-z0-9-]+\.notion\.site)\/[^\s"'<>]*/gi;

export function detectAts(urlValue: string): AtsMatch | null {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean);

  if (GREENHOUSE_HOSTS.has(host)) {
    const boardId = greenhouseBoardId(url, parts);
    if (boardId) {
      return {
        provider: "greenhouse",
        boardId,
        careersUrl: `https://boards.greenhouse.io/${boardId}`,
      };
    }
  }

  if (host === "jobs.lever.co" && parts[0]) {
    return {
      provider: "lever",
      boardId: parts[0],
      careersUrl: `https://jobs.lever.co/${parts[0]}`,
    };
  }

  if (host === "jobs.ashbyhq.com" && parts[0]) {
    return {
      provider: "ashby",
      boardId: parts[0],
      careersUrl: `https://jobs.ashbyhq.com/${parts[0]}`,
    };
  }

  if (host === "jobs.dover.com" && parts[0]) {
    return {
      provider: "dover",
      boardId: parts[0],
      careersUrl: `https://jobs.dover.com/${parts[0]}`,
    };
  }

  if (host === "app.dover.com" && parts[0] === "jobs" && parts[1]) {
    return {
      provider: "dover",
      boardId: parts[1],
      careersUrl: `https://jobs.dover.com/${parts[1]}`,
    };
  }

  if ((host === "apply.workable.com" || host === "jobs.workable.com") && parts[0]) {
    return {
      provider: "workable",
      boardId: parts[0],
      careersUrl: `https://apply.workable.com/${parts[0]}`,
    };
  }

  if (host.endsWith(".workable.com") && host !== "www.workable.com" && host !== "workable.com") {
    const boardId = host.slice(0, -".workable.com".length);
    if (boardId && boardId !== "apply" && boardId !== "jobs") {
      return {
        provider: "workable",
        boardId,
        careersUrl: `https://apply.workable.com/${boardId}`,
      };
    }
  }

  if (host === "ats.rippling.com" && parts[0]) {
    return {
      provider: "rippling",
      boardId: parts[0],
      careersUrl: `https://ats.rippling.com/${parts[0]}/jobs`,
    };
  }

  if (isNotionHiringUrl(urlValue)) {
    const boardId = parts[0] ?? host;
    return {
      provider: "notion",
      boardId,
      careersUrl: `${url.origin}${url.pathname}`.replace(/\/+$/, ""),
    };
  }

  return null;
}

function greenhouseBoardId(url: URL, parts: string[]): string | null {
  const fromQuery = url.searchParams.get("for")?.trim();
  if (fromQuery) {
    return fromQuery;
  }
  if (parts[0] === "embed" && parts[1] === "job_board") {
    return null;
  }
  return parts[0] ?? null;
}

export function extractLinks(html: string, baseUrl: string): string[] {
  const links = new Set<string>();
  const pattern = /(?:href|src)\s*=\s*["']([^"']+)["']/gi;
  for (const match of html.matchAll(pattern)) {
    const raw = match[1]?.trim();
    if (!raw || raw.startsWith("mailto:") || raw.startsWith("javascript:") || raw.startsWith("#")) {
      continue;
    }
    try {
      links.add(new URL(raw, baseUrl).toString());
    } catch {
      // Ignore untrusted markup that is not a usable URL.
    }
  }
  for (const embedded of extractEmbeddedAtsUrls(html)) {
    links.add(embedded);
  }
  return [...links];
}

export function extractEmbeddedAtsUrls(html: string): string[] {
  const urls = new Set<string>();
  for (const match of html.matchAll(ATS_URL_PATTERN)) {
    const raw = match[0]?.replace(/[),.;]+$/, "");
    if (!raw) {
      continue;
    }
    try {
      urls.add(new URL(raw).toString());
    } catch {
      // Ignore truncated or untrusted markup.
    }
  }
  return [...urls];
}

const AGGREGATOR_HOSTS = new Set([
  "linkedin.com",
  "indeed.com",
  "glassdoor.com",
  "ziprecruiter.com",
  "ycombinator.com",
  "workatastartup.com",
  "wellfound.com",
  "angel.co",
]);

const JOB_BOARD_HOSTS = new Set([
  "dover.com",
  "workable.com",
  "rippling.com",
  "notion.site",
  "notion.so",
]);

export function hostMatches(hostname: string, hosts: Set<string>): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  return [...hosts].some((candidate) => host === candidate || host.endsWith(`.${candidate}`));
}

export function isAggregatorHost(urlValue: string): boolean {
  try {
    return hostMatches(new URL(urlValue).hostname, AGGREGATOR_HOSTS);
  } catch {
    return false;
  }
}

export function isKnownJobBoardUrl(urlValue: string): boolean {
  return Boolean(detectAts(urlValue)) || isNotionHiringUrl(urlValue);
}

export function isNotionHiringUrl(urlValue: string): boolean {
  try {
    const url = new URL(urlValue);
    const host = url.hostname.toLowerCase();
    if (!(host.endsWith(".notion.site") || host === "notion.so" || host.endsWith(".notion.so"))) {
      return false;
    }
    return /(join|career|hiring|jobs|work-with)/i.test(`${url.hostname} ${url.pathname}`);
  } catch {
    return false;
  }
}

export function isCareersHostUrl(urlValue: string): boolean {
  try {
    const host = new URL(urlValue).hostname.toLowerCase().replace(/^www\./, "");
    return /^(jobs|careers)\./.test(host) || /\.(jobs|careers)$/.test(host);
  } catch {
    return false;
  }
}

export function looksLikeCareersUrl(urlValue: string): boolean {
  try {
    const url = new URL(urlValue);
    if (isAggregatorHost(urlValue)) {
      return false;
    }
    if (detectAts(urlValue) || isNotionHiringUrl(urlValue)) {
      return true;
    }
    const path = url.pathname.toLowerCase();
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (/\.(js|mjs|css|json|map|png|jpe?g|gif|svg|webp|woff2?|ico)(\?|$)/.test(path)) {
      return false;
    }
    if (/\/(_next|cdn|static|assets|chunks|media)\//.test(path)) {
      return false;
    }
    const pathLooksLikeCareers =
      /(^|\/)(careers?|jobs|join-us|joinus|work-with-us|open-roles|opportunities)(\/|$)/.test(path);
    return pathLooksLikeCareers || isCareersHostUrl(urlValue);
  } catch {
    return false;
  }
}

export function pageLooksLikeCareers(html: string): boolean {
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "";
  const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "";
  const text = `${title} ${heading}`.replace(/<[^>]+>/g, " ");
  if (/\b(404|not found|page could not be found)\b/i.test(text)) {
    return false;
  }
  return /\b(careers?|jobs|open roles?|we're hiring|join (our|the) team|work at|join us)\b/i.test(text);
}

export function pageLooksInvalid(html: string, urlValue = ""): boolean {
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "";
  if (/\b(404|not found|page could not be found)\b/i.test(title)) {
    return true;
  }
  try {
    const url = new URL(urlValue);
    if (url.hostname.endsWith("workable.com") && url.pathname.replace(/\/+$/, "") === "/oops") {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function textMentionsCompany(text: string, companyName: string, website: string | null): boolean {
  const haystack = text.toLowerCase();
  const name = companyName.trim().toLowerCase();
  if (name.length >= 3 && haystack.includes(name)) {
    return true;
  }
  if (!website) {
    return false;
  }
  try {
    const domain = new URL(website.includes("://") ? website : `https://${website}`).hostname
      .toLowerCase()
      .replace(/^www\./, "");
    return Boolean(domain && haystack.includes(domain));
  } catch {
    return false;
  }
}
