import { detectAts } from "./ats.js";
import { decodeHtmlEntities, htmlToText } from "./normalizeJob.js";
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

export function parseHnComment(comment: HnItem, threadKind: "hiring" | "freelancer"): ParsedHnPost | null {
  const html = decodeHtmlEntities(comment.text ?? "");
  const text = htmlToText(html);
  if (!text) {
    return null;
  }
  if (/\b(applications closed|no longer accepting applications|position filled)\b/i.test(text)) {
    return null;
  }
  const seekingWork = /\bseeking work\b/i.test(text) && !/\bseeking freelancer\b/i.test(text.split("\n")[0] ?? text);
  if (seekingWork) {
    return {
      companyName: comment.by ?? "unknown",
      title: "Seeking work",
      location: null,
      workplaceType: null,
      employmentType: "contract",
      description: text,
      applicationUrl: hnCommentUrl(comment.id),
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

  const headerHtml = html.split(/<p>/i)[0] ?? html;
  const header = htmlToText(headerHtml) || text.split(/(?<=\S)\s{2,}|\n/)[0] || text;
  const parts = header.split("|").map((part) => part.trim()).filter(Boolean);
  const companyName = truncate(cleanCompany(parts[0] ?? "") || comment.by || "unknown", 80);
  const title = truncate(parts[1] || inferTitle(text) || "Engineering role", 120);
  const location = inferLocation(parts, text);
  const workplaceType = inferWorkplace(parts, text);
  const employmentType =
    threadKind === "freelancer" ? "contract" : inferEmployment(parts, text);
  const links = extractLinks(html);
  const emails = extractEmails(text);
  const atsUrl = links.find((link) => detectAts(link)) ?? null;
  const applyUrl = atsUrl ?? links.find((link) => /apply|jobs|careers|greenhouse|lever|ashby/i.test(link)) ?? hnCommentUrl(comment.id);
  const hiringContact = emails.find((email) => /hiring|jobs|talent|careers|recruit/i.test(email)) ?? emails[0] ?? null;
  const founderContact = emails.find((email) => /founder|ceo|founders/i.test(email)) ?? null;

  return {
    companyName,
    title,
    location,
    workplaceType,
    employmentType,
    description: text,
    applicationUrl: applyUrl,
    applicationInstructions: buildInstructions(applyUrl, emails, hnCommentUrl(comment.id)),
    hiringContact,
    founderContact,
    companyStage: extractStage(text),
    companySize: extractSize(text),
    companyWebsite: links.find((link) => !detectAts(link) && !/ycombinator\.com|news\.ycombinator/i.test(link)) ?? null,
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

function cleanCompany(value: string): string {
  return value.replace(/^(seeking freelancer|who is hiring)\s*[:|-]?\s*/i, "").replace(/\s+\(.*https?:.*$/i, "").trim();
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1).trim()}…` : value;
}

function inferTitle(text: string): string | null {
  const match = text.match(
    /\b(Forward Deployed Engineer|Product Engineer|Founding Engineer|Applied AI Engineer|AI Engineer|Software Engineer|Full[- ]stack Engineer)\b/i,
  );
  return match?.[1] ?? null;
}

function inferLocation(parts: string[], text: string): string | null {
  const fromHeader = parts.find((part) =>
    /\b(remote|hybrid|onsite|on-site|washington|dc|united states|usa|u\.s\.)\b/i.test(part),
  );
  return fromHeader ?? (/\bremote\b/i.test(text) ? "Remote" : null);
}

function inferWorkplace(parts: string[], text: string): string | null {
  const haystack = `${parts.join(" ")} ${text}`.toLowerCase();
  if (/\bhybrid\b/.test(haystack)) return "hybrid";
  if (/\b(remote|work from home)\b/.test(haystack)) return "remote";
  if (/\b(onsite|on-site|in[- ]office)\b/.test(haystack)) return "onsite";
  return null;
}

function inferEmployment(parts: string[], text: string): string | null {
  const haystack = `${parts.join(" ")} ${text}`.toLowerCase();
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
  const match = text.match(/\b(?:team of|we(?:'re| are) a team of|)\s*(\d{1,4})\s*(?:person|people|engineers?|employees?)?\b/i);
  if (match?.[1] && /\b(team of|engineers?|employees?|people|person)\b/i.test(match[0])) {
    return match[1];
  }
  const engineers = text.match(/\b(\d{1,3})\s+(?:person|people|engineers?|employees?)\b/i);
  return engineers?.[1] ?? null;
}

function extractEmails(text: string): string[] {
  return [...text.matchAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi)].map((match) => match[0]!.toLowerCase());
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
