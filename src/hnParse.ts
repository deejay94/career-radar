import { detectAts } from "./ats.js";
import { classifyContacts, extractEmails } from "./contacts.js";
import { decodeHtmlEntities, htmlToMultilineText, htmlToText } from "./normalizeJob.js";
import { hnCommentUrl, HN_PROVIDER, HN_SOURCE_NAME, type HnItem } from "./hnApi.js";
import type { RetrievedJob } from "./retrieveJob.js";

export type ParsedHnPost = {
  companyName: string;
  title: string;
  location: string | null;
  workplaceType: string | null;
  employmentType: string | null;
  description: string;
  applicationUrl: string;
  applicationInstructions: string | null;
  hiringContact: string | null;
  founderContact: string | null;
  companyStage: string | null;
  companySize: string | null;
  companyWebsite: string | null;
  atsUrl: string | null;
  seekingWork: boolean;
};

const LOCATION_HINT =
  /\b(remote|hybrid|onsite|on-site|washington|dc|united states|usa|u\.s\.|canada|europe|nyc|san francisco|sf|london)\b/i;
const TITLE_HINT =
  /\b(engineer|developer|founding|intern|scientist|designer|architect|manager|full[- ]stack|frontend|backend|sre|devops)\b/i;

export function parseHnComment(comment: HnItem, threadKind: "hiring" | "freelancer"): ParsedHnPost | null {
  return parseHnPostText(comment.text ?? "", {
    threadKind,
    author: comment.by ?? null,
    commentId: comment.id,
    parentId: comment.parent ?? null,
  });
}

export function parseHnPostText(
  raw: string,
  options: {
    threadKind: "hiring" | "freelancer";
    author?: string | null;
    commentId?: number | null;
    parentId?: number | null;
  },
): ParsedHnPost | null {
  const html = decodeHtmlEntities(raw);
  const multiline = htmlToMultilineText(html);
  const text = htmlToText(html);
  if (!text) {
    return null;
  }
  if (/\b(applications closed|no longer accepting applications|position filled)\b/i.test(text)) {
    return null;
  }
  const seekingWork = /\bseeking work\b/i.test(text) && !/\bseeking freelancer\b/i.test(multiline.split("\n")[0] ?? text);
  const commentUrl = options.commentId ? hnCommentUrl(options.commentId) : "https://news.ycombinator.com/";
  if (seekingWork) {
    return {
      companyName: options.author ?? "unknown",
      title: "Seeking work",
      location: null,
      workplaceType: null,
      employmentType: "contract",
      description: text,
      applicationUrl: commentUrl,
      applicationInstructions: null,
      hiringContact: null,
      founderContact: null,
      companyStage: null,
      companySize: null,
      companyWebsite: null,
      atsUrl: null,
      seekingWork: true,
    };
  }

  const header = extractHeader(multiline, text);
  const links = extractLinks(html);
  const emails = extractEmails(text);
  const contacts = classifyContacts(text, emails);
  const atsUrl = links.find((link) => detectAts(link)) ?? null;
  const applyUrl =
    atsUrl ?? links.find((link) => /apply|jobs|careers|greenhouse|lever|ashby|tally\.so/i.test(link)) ?? commentUrl;
  const website =
    header.website ??
    links.find((link) => !detectAts(link) && !/ycombinator\.com|news\.ycombinator|tally\.so/i.test(link)) ??
    websiteFromEmail(contacts.hiringContact ?? contacts.founderContact);

  return {
    companyName: truncate(header.companyName || options.author || "unknown", 80),
    title: truncate(header.title || inferTitle(text) || "Engineering role", 120),
    location: header.location ?? inferLocation(text),
    workplaceType: inferWorkplace(`${header.location ?? ""} ${text}`),
    employmentType: options.threadKind === "freelancer" ? "contract" : inferEmployment(`${header.employment ?? ""} ${text}`),
    description: text,
    applicationUrl: applyUrl,
    applicationInstructions: buildInstructions(applyUrl, emails, commentUrl),
    hiringContact: contacts.hiringContact,
    founderContact: contacts.founderContact,
    companyStage: extractStage(text),
    companySize: extractSize(text),
    companyWebsite: website,
    atsUrl,
    seekingWork: false,
  };
}

export function hnPostToRetrieved(comment: HnItem, parsed: ParsedHnPost): RetrievedJob {
  const commentUrl = hnCommentUrl(comment.id);
  return {
    companyName: parsed.companyName,
    title: parsed.title,
    description: parsed.description,
    location: parsed.location,
    workplaceType: parsed.workplaceType,
    employmentType: parsed.employmentType,
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    salaryInterval: null,
    salaryText: null,
    applicationUrl: parsed.applicationUrl,
    sourceUrl: commentUrl,
    canonicalUrl: commentUrl,
    provider: HN_PROVIDER,
    boardId: String(comment.parent ?? "hn"),
    externalId: String(comment.id),
    careersUrl: parsed.atsUrl,
    postingStatus: "open",
    retrievalError: null,
    sourceName: HN_SOURCE_NAME,
    attribution: `Hacker News comment ${commentUrl}`,
    companyStage: parsed.companyStage,
    companySize: parsed.companySize,
    companyWebsite: parsed.companyWebsite,
    hiringContact: parsed.hiringContact,
    founderContact: parsed.founderContact,
    applicationInstructions: parsed.applicationInstructions,
    verificationStatus: "recently_posted",
  };
}

function extractHeader(
  multiline: string,
  text: string,
): { companyName: string; title: string | null; location: string | null; employment: string | null; website: string | null } {
  const firstLine = (multiline.split("\n").find((line) => line.trim()) ?? text).replace(/^\*+|\*+$/g, "").trim();
  const hiringBanner = firstLine.match(/^\*?([A-Z0-9][\w.&+-]{1,40})\s+is hiring:\s*(.+)$/i);
  if (hiringBanner) {
    const rest = hiringBanner[2] ?? "";
    const [roles, location] = rest.split("|").map((part) => part.trim());
    return {
      companyName: cleanCompany(hiringBanner[1] ?? ""),
      title: roles || inferTitle(text),
      location: preferredLocation(text, location),
      employment: labeledValue(text, "employment"),
      website: extractWebsite(text),
    };
  }

  const dashed = firstLine.match(/^([A-Z0-9][\w.&+-]{1,40})\s+--\s+(https?:\/\/\S+)\s+--\s+(.+)$/i);
  if (dashed) {
    return {
      companyName: cleanCompany(dashed[1] ?? ""),
      title: inferTitle(text),
      location: preferredLocation(text, dashed[3]),
      employment: labeledValue(text, "employment"),
      website: dashed[2] ?? extractWebsite(text),
    };
  }

  const parts = firstLine.split("|").map((part) => part.replace(/^\*+|\*+$/g, "").trim()).filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0] ?? "";
    const second = parts[1] ?? "";
    if (looksLikeJobTitle(first) && !looksLikeCompanyName(first)) {
      return {
        companyName: inferCompanyFromBody(text) || first,
        title: first,
        location: preferredLocation(text, looksLikeLocation(second) ? second : null),
        employment: parts.find((part) => /\b(full[- ]time|contract|intern)/i.test(part)) ?? labeledValue(text, "employment"),
        website: extractWebsite(text),
      };
    }
    const title = looksLikeLocation(second) && !looksLikeJobTitle(second) ? inferTitle(text) : second;
    const locationSource =
      parts.find((part, index) => index > 0 && looksLikeLocation(part)) ??
      labeledValue(text, "location") ??
      (looksLikeLocation(second) ? second : inferLocation(text));
    const location = preferredLocation(text, locationSource);
    return {
      companyName: cleanCompany(first),
      title,
      location,
      employment: parts.find((part) => /\b(full[- ]time|contract|intern)/i.test(part)) ?? labeledValue(text, "employment"),
      website: extractWebsite(text),
    };
  }

  const companyGuess = cleanCompany(firstLine.split(/[.|]/)[0] ?? "");
  return {
    companyName: looksLikeCompanyName(companyGuess) ? companyGuess : inferCompanyFromBody(text) || companyGuess,
    title: inferTitle(text),
    location: preferredLocation(text, null),
    employment: labeledValue(text, "employment"),
    website: extractWebsite(text),
  };
}

function looksLikeLocation(value: string): boolean {
  const cleaned = sanitizeLocation(value);
  return Boolean(cleaned && LOCATION_HINT.test(cleaned));
}

function preferredLocation(text: string, headerLocation?: string | null): string | null {
  return sanitizeLocation(labeledValue(text, "location")) ?? sanitizeLocation(headerLocation) ?? sanitizeLocation(inferLocation(text));
}

function sanitizeLocation(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  let cleaned = value.replace(/^\*+|\*+$/g, "").trim();
  cleaned = (cleaned.split(/\s*\*\s*/)[0] ?? cleaned).trim();
  cleaned = cleaned.replace(/\s+/g, " ");
  const leading = cleaned.match(
    /^(.{2,120}?)(?:\s+(?:we(?:'re| are)|i(?:'m| am)|apply|join)\b|[.!?]\s+[A-Z]|\s+https?:\/\/)/i,
  );
  if (leading?.[1]) {
    cleaned = leading[1].replace(/[.,;:]+$/, "").trim();
  }
  if (!cleaned) {
    return null;
  }
  if (
    cleaned.length > 120 ||
    /\b(is hiring|we're|we are|i'm|apply at|https?:\/\/)\b/i.test(cleaned) ||
    /[.!?]\s+[A-Z]/.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function looksLikeJobTitle(value: string): boolean {
  return TITLE_HINT.test(value) && value.length < 80;
}

function looksLikeCompanyName(value: string): boolean {
  return Boolean(value) && value.length <= 60 && !looksLikeJobTitle(value) && !/^https?:/i.test(value);
}

function cleanCompany(value: string): string {
  return value
    .replace(/^(seeking freelancer|who is hiring)\s*[:|-]?\s*/i, "")
    .replace(/\s+\(.*https?:.*$/i, "")
    .replace(/\s+\((?:yc\s*)?[sw]\d{2}.*$/i, "")
    .replace(/\s+\((?:pre[- ]seed|seed|series\s+[a-d]).*$/i, "")
    .replace(/\s+--\s+https?:.*$/i, "")
    .replace(/[*]+/g, "")
    .trim();
}

function inferCompanyFromBody(text: string): string | null {
  const via = text.match(/\bvia\s+([A-Z][\w.&+-]{1,40})\b/);
  if (via?.[1]) {
    return via[1];
  }
  const named = text.match(/\b([A-Z][\w.&+-]{1,40})\s+\(https?:\/\//);
  return named?.[1] ?? null;
}

function inferTitle(text: string): string | null {
  const labeled = labeledValue(text, "role") ?? labeledValue(text, "position");
  if (labeled) {
    return labeled;
  }
  const match = text.match(
    /\b(Forward Deployed Engineer|Product Engineer|Founding Engineer|Applied AI Engineer|AI Engineer|Software Engineer|Full[- ]stack Engineer|Full[- ]Stack Developer|Support Engineer)\b/i,
  );
  return match?.[1] ?? null;
}

function inferLocation(text: string): string | null {
  const labeled = sanitizeLocation(labeledValue(text, "location"));
  if (labeled) {
    return labeled;
  }
  const remoteUs = text.match(/\bremote(?:\s*[-:(]\s*|\s+)(?:us|u\.s\.|united states)[^.\n]{0,40}/i);
  if (remoteUs) {
    return sanitizeLocation(remoteUs[0]);
  }
  return /\bremote\b/i.test(text) ? "Remote" : null;
}

function inferWorkplace(text: string): string | null {
  const haystack = text.toLowerCase();
  if (/\bhybrid\b/.test(haystack)) return "hybrid";
  if (/\b(remote|work from home)\b/.test(haystack)) return "remote";
  if (/\b(onsite|on-site|in[- ]office)\b/.test(haystack)) return "onsite";
  return null;
}

function inferEmployment(text: string): string | null {
  const haystack = text.toLowerCase();
  if (/\b(intern|internship)\b/.test(haystack)) return "internship";
  if (/\b(contract|contractor|freelance)\b/.test(haystack)) return "contract";
  if (/\bfull[- ]time\b/.test(haystack)) return "full-time";
  return null;
}

function extractStage(text: string): string | null {
  const match = text.match(/\b(pre[- ]seed|seed(?:[- ]stage)?|series\s+[abc]|yc\s*[sw]\d{2})\b/i);
  return match?.[1]?.toLowerCase() ?? null;
}

function extractSize(text: string): string | null {
  const match = text.match(/\b(?:team of|we(?:'re| are) a team of)\s*(\d{1,4})\b/i);
  if (match?.[1]) {
    return match[1];
  }
  const engineers = text.match(/\b(\d{1,3})\s+(?:person|people|engineers?|employees?)\b/i);
  return engineers?.[1] ?? null;
}

function labeledValue(text: string, label: string): string | null {
  const match = text.match(new RegExp(`\\*?\\b${label}\\*?\\s*:\\s*\\*?\\s*([^|*\\n]{2,80})`, "i"));
  return match?.[1]?.trim() ?? null;
}

function extractWebsite(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s)]+/i);
  if (!match) {
    return null;
  }
  const url = match[0].replace(/[.,;]+$/, "");
  return detectAts(url) || /ycombinator\.com|tally\.so/i.test(url) ? null : url;
}

function websiteFromEmail(email: string | null): string | null {
  const domain = email?.split("@")[1];
  if (!domain || /gmail\.com|protonmail\.com|yahoo\.com|hotmail\.com/i.test(domain)) {
    return null;
  }
  return `https://${domain}`;
}

function extractLinks(html: string): string[] {
  const links = new Set<string>();
  for (const match of html.matchAll(/href=["']([^"']+)["']/gi)) {
    const raw = match[1]?.trim();
    if (raw?.startsWith("http")) {
      links.add(raw);
    }
  }
  for (const match of htmlToText(html).matchAll(/https?:\/\/[^\s)]+/gi)) {
    links.add(match[0]!.replace(/[.,;]+$/, ""));
  }
  return [...links];
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1).trim()}…` : value;
}

function buildInstructions(applyUrl: string, emails: string[], commentUrl: string): string {
  const parts = [`Original HN comment: ${commentUrl}`];
  if (applyUrl !== commentUrl) {
    parts.push(`Apply: ${applyUrl}`);
  }
  if (emails.length > 0) {
    parts.push(`Email: ${emails.join(", ")}`);
  }
  return parts.join(" · ");
}
