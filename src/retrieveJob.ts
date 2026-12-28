import { detectAts } from "./ats.js";
import { fetchAshbyBoard, ashbyIdFromUrl, type AshbyJob } from "./ashbyJobs.js";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";
import { htmlToText } from "./normalizeJob.js";
import { postingLooksExpired, postingLooksLikeJob } from "./jobSearch.js";

export type RetrievedJob = {
  companyName: string;
  title: string;
  description: string | null;
  location: string | null;
  workplaceType: string | null;
  employmentType: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  salaryInterval: string | null;
  salaryText: string | null;
  applicationUrl: string;
  sourceUrl: string;
  canonicalUrl: string;
  provider: string | null;
  boardId: string | null;
  externalId: string | null;
  careersUrl: string | null;
  postingStatus: "open" | "closed" | "unknown";
  retrievalError: string | null;
  sourceName?: string | null;
  attribution?: string | null;
  companyStage?: string | null;
  companySize?: string | null;
  companyWebsite?: string | null;
  hiringContact?: string | null;
  founderContact?: string | null;
  applicationInstructions?: string | null;
  verificationStatus?: string | null;
};

export type RetrieveOptions = SafeFetchOptions & {
  ashbyBoards?: Map<string, AshbyJob[]>;
};

export async function retrieveJobPosting(
  lead: { companyName: string; title: string; url: string },
  options: RetrieveOptions = {},
): Promise<RetrievedJob> {
  const ats = detectAts(lead.url);
  try {
    if (ats?.provider === "greenhouse") {
      return await retrieveGreenhouseJob(lead, ats.boardId, options);
    }
    if (ats?.provider === "lever") {
      return await retrieveLeverJob(lead, ats.boardId, options);
    }
    if (ats?.provider === "ashby") {
      return await retrieveAshbyJob(lead, ats.boardId, options);
    }
    if (ats?.provider === "workable") {
      return await retrieveWorkableJob(lead, ats.boardId, options);
    }
    return await retrievePublicJobPage(lead, options);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : undefined;
    const closed = status === 404;
    return emptyRetrieved(lead, {
      provider: ats?.provider ?? null,
      boardId: ats?.boardId ?? null,
      careersUrl: ats?.careersUrl ?? null,
      postingStatus: closed ? "closed" : "unknown",
      retrievalError: error instanceof Error ? error.message : "Job posting could not be fetched.",
    });
  }
}

async function retrieveGreenhouseJob(
  lead: { companyName: string; title: string; url: string },
  boardId: string,
  options: SafeFetchOptions,
): Promise<RetrievedJob> {
  const jobId = greenhouseJobId(lead.url);
  if (!jobId) {
    return retrievePublicJobPage(lead, options);
  }
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardId)}/jobs/${encodeURIComponent(jobId)}?pay_transparency=true`;
  const response = await safeFetch(url, { ...options, headers: { accept: "application/json", ...options.headers } });
  const payload = JSON.parse(response.body) as {
    id?: string | number;
    title?: string;
    absolute_url?: string;
    location?: { name?: string };
    content?: string;
    pay_input_ranges?: Array<{ min_cents?: number; max_cents?: number; currency_type?: string; title?: string }>;
  };
  const pay = payload.pay_input_ranges?.[0];
  const description = payload.content ? htmlToText(payload.content) : null;
  const applicationUrl = payload.absolute_url?.trim() || lead.url;
  return {
    companyName: lead.companyName,
    title: payload.title?.trim() || lead.title,
    description,
    location: payload.location?.name?.trim() || null,
    workplaceType: null,
    employmentType: null,
    salaryMin: pay?.min_cents != null ? pay.min_cents / 100 : null,
    salaryMax: pay?.max_cents != null ? pay.max_cents / 100 : null,
    salaryCurrency: pay?.currency_type ?? null,
    salaryInterval: pay ? "year" : null,
    salaryText: pay?.title ?? null,
    applicationUrl,
    sourceUrl: applicationUrl,
    canonicalUrl: canonicalize(applicationUrl),
    provider: "greenhouse",
    boardId,
    externalId: String(payload.id ?? jobId),
    careersUrl: `https://boards.greenhouse.io/${boardId}`,
    postingStatus: description || payload.title ? "open" : "unknown",
    retrievalError: null,
  };
}

async function retrieveLeverJob(
  lead: { companyName: string; title: string; url: string },
  boardId: string,
  options: SafeFetchOptions,
): Promise<RetrievedJob> {
  const jobId = leverJobId(lead.url);
  if (!jobId) {
    return retrievePublicJobPage(lead, options);
  }
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(boardId)}/${encodeURIComponent(jobId)}`;
  const response = await safeFetch(url, { ...options, headers: { accept: "application/json", ...options.headers } });
  const payload = JSON.parse(response.body) as {
    id?: string;
    text?: string;
    hostedUrl?: string;
    applyUrl?: string;
    workplaceType?: string;
    descriptionPlain?: string;
    description?: string;
    categories?: { location?: string; commitment?: string };
    salaryRange?: { currency?: string; interval?: string; min?: number; max?: number };
  };
  const applicationUrl = payload.applyUrl?.trim() || payload.hostedUrl?.trim() || lead.url;
  const description = payload.descriptionPlain?.trim() || (payload.description ? htmlToText(payload.description) : null);
  return {
    companyName: lead.companyName,
    title: payload.text?.trim() || lead.title,
    description,
    location: payload.categories?.location?.trim() || null,
    workplaceType: payload.workplaceType ?? null,
    employmentType: payload.categories?.commitment ?? null,
    salaryMin: payload.salaryRange?.min ?? null,
    salaryMax: payload.salaryRange?.max ?? null,
    salaryCurrency: payload.salaryRange?.currency ?? null,
    salaryInterval: payload.salaryRange?.interval ?? null,
    salaryText: null,
    applicationUrl,
    sourceUrl: payload.hostedUrl?.trim() || applicationUrl,
    canonicalUrl: canonicalize(payload.hostedUrl?.trim() || applicationUrl),
    provider: "lever",
    boardId,
    externalId: payload.id ?? jobId,
    careersUrl: `https://jobs.lever.co/${boardId}`,
    postingStatus: description || payload.text ? "open" : "unknown",
    retrievalError: null,
  };
}

async function retrieveAshbyJob(
  lead: { companyName: string; title: string; url: string },
  boardId: string,
  options: RetrieveOptions,
): Promise<RetrievedJob> {
  const cache = options.ashbyBoards ?? new Map<string, AshbyJob[]>();
  let jobs = cache.get(boardId);
  if (!jobs) {
    try {
      jobs = await fetchAshbyBoard(boardId, options);
      cache.set(boardId, jobs);
    } catch {
      return retrievePublicJobPage(lead, options);
    }
  }
  const wantedId = ashbyIdFromUrl(lead.url);
  const match =
    jobs.find((job) => job.externalId && wantedId && job.externalId === wantedId) ||
    jobs.find((job) => canonicalize(job.sourceUrl) === canonicalize(lead.url));
  if (!match) {
    return emptyRetrieved(lead, {
      provider: "ashby",
      boardId,
      careersUrl: `https://jobs.ashbyhq.com/${boardId}`,
      postingStatus: "closed",
      retrievalError: "Ashby board no longer lists this posting.",
    });
  }
  return {
    companyName: lead.companyName,
    title: match.title,
    description: match.description ? htmlToText(match.description) : null,
    location: match.location,
    workplaceType: match.workplaceType,
    employmentType: match.employmentType,
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    salaryInterval: null,
    salaryText: match.salaryText,
    applicationUrl: match.applicationUrl,
    sourceUrl: match.sourceUrl,
    canonicalUrl: canonicalize(match.sourceUrl),
    provider: "ashby",
    boardId,
    externalId: match.externalId,
    careersUrl: `https://jobs.ashbyhq.com/${boardId}`,
    postingStatus: "open",
    retrievalError: null,
  };
}

async function retrieveWorkableJob(
  lead: { companyName: string; title: string; url: string },
  boardId: string,
  options: SafeFetchOptions,
): Promise<RetrievedJob> {
  const shortcode = workableShortcode(lead.url);
  if (!shortcode) {
    return retrievePublicJobPage(lead, options);
  }
  try {
    const response = await safeFetch(
      `https://apply.workable.com/api/v2/accounts/${encodeURIComponent(boardId)}/jobs/${encodeURIComponent(shortcode)}`,
      { ...options, headers: { accept: "application/json", ...options.headers } },
    );
    const payload = JSON.parse(response.body) as {
      title?: string;
      description?: string;
      requirements?: string;
      benefits?: string;
      workplace?: string;
      type?: string;
      state?: string;
      location?: { city?: string; region?: string; country?: string };
    };
    if (payload.state && payload.state !== "published") {
      return emptyRetrieved(lead, {
        provider: "workable",
        boardId,
        careersUrl: `https://apply.workable.com/${boardId}`,
        postingStatus: "closed",
        retrievalError: "Workable posting is not published.",
      });
    }
    const location = [payload.location?.city, payload.location?.region, payload.location?.country]
      .filter(Boolean)
      .join(", ");
    const description = [payload.description, payload.requirements, payload.benefits]
      .filter(Boolean)
      .map((part) => htmlToText(part ?? ""))
      .join(" ");
    const applicationUrl = `https://apply.workable.com/${boardId}/j/${shortcode}`;
    return {
      companyName: lead.companyName,
      title: payload.title?.trim() || lead.title,
      description: description || null,
      location: location || null,
      workplaceType: payload.workplace ?? null,
      employmentType: payload.type ?? null,
      salaryMin: null,
      salaryMax: null,
      salaryCurrency: null,
      salaryInterval: null,
      salaryText: null,
      applicationUrl,
      sourceUrl: applicationUrl,
      canonicalUrl: canonicalize(applicationUrl),
      provider: "workable",
      boardId,
      externalId: shortcode,
      careersUrl: `https://apply.workable.com/${boardId}`,
      postingStatus: "open",
      retrievalError: null,
    };
  } catch {
    return retrievePublicJobPage(lead, options);
  }
}

async function retrievePublicJobPage(
  lead: { companyName: string; title: string; url: string },
  options: SafeFetchOptions,
): Promise<RetrievedJob> {
  const page = await safeFetch(lead.url, options);
  if (postingLooksExpired(page.body, page.url)) {
    return emptyRetrieved(lead, {
      sourceUrl: page.url,
      canonicalUrl: canonicalize(page.url),
      postingStatus: "closed",
      retrievalError: "Posting is missing, closed, or expired.",
    });
  }
  const jsonLd = extractJobPostingJsonLd(page.body);
  const description =
    (jsonLd?.description ? htmlToText(jsonLd.description) : null) ||
    htmlToText(page.body).slice(0, 20_000) ||
    null;
  if (!jsonLd && !postingLooksLikeJob(page.body, lead.title)) {
    return emptyRetrieved(lead, {
      sourceUrl: page.url,
      canonicalUrl: canonicalize(page.url),
      postingStatus: "unknown",
      retrievalError: "Page is accessible but is not a specific job posting.",
    });
  }
  const ats = detectAts(page.url);
  return {
    companyName: jsonLd?.companyName || lead.companyName,
    title: jsonLd?.title || lead.title,
    description,
    location: jsonLd?.location ?? null,
    workplaceType: jsonLd?.workplaceType ?? null,
    employmentType: jsonLd?.employmentType ?? null,
    salaryMin: jsonLd?.salaryMin ?? null,
    salaryMax: jsonLd?.salaryMax ?? null,
    salaryCurrency: jsonLd?.salaryCurrency ?? null,
    salaryInterval: jsonLd?.salaryInterval ?? null,
    salaryText: jsonLd?.salaryText ?? null,
    applicationUrl: jsonLd?.applicationUrl || page.url,
    sourceUrl: page.url,
    canonicalUrl: canonicalize(jsonLd?.applicationUrl || page.url),
    provider: ats?.provider ?? (jsonLd ? "jsonld" : "page"),
    boardId: ats?.boardId ?? null,
    externalId: jsonLd?.externalId ?? null,
    careersUrl: ats?.careersUrl ?? null,
    postingStatus: "open",
    retrievalError: null,
  };
}

export function extractJobPostingJsonLd(html: string): {
  title: string | null;
  companyName: string | null;
  description: string | null;
  location: string | null;
  workplaceType: string | null;
  employmentType: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  salaryInterval: string | null;
  salaryText: string | null;
  applicationUrl: string | null;
  externalId: string | null;
} | null {
  const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const block of blocks) {
    const raw = block[1]?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const posting = findJobPosting(parsed);
      if (!posting) continue;
      const salary = posting.baseSalary && typeof posting.baseSalary === "object" ? posting.baseSalary : null;
      const value = salary && typeof salary === "object" && "value" in salary ? (salary.value as Record<string, unknown>) : null;
      return {
        title: stringField(posting.title),
        companyName: organizationName(posting.hiringOrganization),
        description: stringField(posting.description),
        location: jobLocation(posting.jobLocation),
        workplaceType: stringField(posting.jobLocationType),
        employmentType: Array.isArray(posting.employmentType)
          ? posting.employmentType.map(String).join(", ")
          : stringField(posting.employmentType),
        salaryMin: numberField(value?.minValue) ?? numberField(value?.value),
        salaryMax: numberField(value?.maxValue) ?? numberField(value?.value),
        salaryCurrency: stringField(salary && typeof salary === "object" ? (salary as Record<string, unknown>).currency : null),
        salaryInterval: stringField(value?.unitText),
        salaryText: null,
        applicationUrl: stringField(posting.url),
        externalId: stringField(posting.identifier) ?? identifierValue(posting.identifier),
      };
    } catch {
      // Ignore untrusted JSON-LD blocks.
    }
  }
  return null;
}

function findJobPosting(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findJobPosting(item);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const type = record["@type"];
  if (type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"))) {
    return record;
  }
  if (record["@graph"]) {
    return findJobPosting(record["@graph"]);
  }
  return null;
}

function greenhouseJobId(urlValue: string): string | null {
  try {
    const parts = new URL(urlValue).pathname.split("/").filter(Boolean);
    const index = parts.indexOf("jobs");
    return index >= 0 ? (parts[index + 1] ?? null) : null;
  } catch {
    return null;
  }
}

function workableShortcode(urlValue: string): string | null {
  try {
    const parts = new URL(urlValue).pathname.split("/").filter(Boolean);
    const index = parts.indexOf("j");
    return index >= 0 ? (parts[index + 1] ?? null) : (parts[1] ?? null);
  } catch {
    return null;
  }
}

function leverJobId(urlValue: string): string | null {
  try {
    const parts = new URL(urlValue).pathname.split("/").filter(Boolean);
    return parts[1] && parts[1] !== "apply" ? parts[1] : null;
  } catch {
    return null;
  }
}

function canonicalize(urlValue: string): string {
  try {
    const url = new URL(urlValue);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/(apply|application)$/i, "");
    return url.toString().replace(/\/+$/, "");
  } catch {
    return urlValue;
  }
}

function emptyRetrieved(
  lead: { companyName: string; title: string; url: string },
  extras: Partial<RetrievedJob>,
): RetrievedJob {
  return {
    companyName: lead.companyName,
    title: lead.title,
    description: null,
    location: null,
    workplaceType: null,
    employmentType: null,
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    salaryInterval: null,
    salaryText: null,
    applicationUrl: lead.url,
    sourceUrl: extras.sourceUrl ?? lead.url,
    canonicalUrl: extras.canonicalUrl ?? canonicalize(lead.url),
    provider: extras.provider ?? null,
    boardId: extras.boardId ?? null,
    externalId: extras.externalId ?? null,
    careersUrl: extras.careersUrl ?? null,
    postingStatus: extras.postingStatus ?? "unknown",
    retrievalError: extras.retrievalError ?? null,
  };
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function organizationName(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "name" in value) {
    return stringField((value as { name?: unknown }).name);
  }
  return null;
}

function jobLocation(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(jobLocation).filter(Boolean).join("; ") || null;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.address && typeof record.address === "object") {
      const address = record.address as Record<string, unknown>;
      return [address.addressLocality, address.addressRegion, address.addressCountry]
        .map((part) => (typeof part === "string" ? part : null))
        .filter(Boolean)
        .join(", ") || null;
    }
    return stringField(record.name);
  }
  return null;
}

function identifierValue(value: unknown): string | null {
  if (value && typeof value === "object" && "value" in value) {
    return stringField((value as { value?: unknown }).value);
  }
  return null;
}
