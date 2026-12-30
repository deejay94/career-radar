import { createHash } from "node:crypto";

export type RemoteEligibility = "remote" | "hybrid" | "onsite" | "unknown";
export type EmploymentType = "full-time" | "contract" | "internship" | "part-time" | "unknown";
export type EligibilityFlag = "meets" | "does_not_meet" | "unknown";
export type YcAffiliation = "confirmed" | "unconfirmed" | "unknown";
export type PostingStatus = "open" | "closed" | "unknown";

export type SalaryInfo = {
  min: number | null;
  max: number | null;
  currency: string | null;
  interval: string | null;
  text: string | null;
};

export type NormalizedJobFields = {
  title: string;
  description: string | null;
  location: string | null;
  remoteEligibility: RemoteEligibility;
  employmentType: EmploymentType;
  salary: SalaryInfo;
  locationEligibility: EligibilityFlag;
  employmentEligibility: EligibilityFlag;
  contentHash: string;
};

const COMPLETE_DESCRIPTION_MIN = 280;

export function htmlToText(value: string): string {
  return htmlToMultilineText(value).replace(/\s+/g, " ").trim();
}

export function htmlToMultilineText(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<p\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
}

export function hasCompleteDescription(description: string | null | undefined): boolean {
  return Boolean(description && description.trim().length >= COMPLETE_DESCRIPTION_MIN);
}

export function normalizeEmploymentType(value: string | null | undefined, title = "", description = ""): EmploymentType {
  if (value) {
    const normalized = value.toLowerCase().replace(/[^a-z]+/g, "");
    if (normalized === "fulltime") return "full-time";
    if (normalized === "intern" || normalized === "internship") return "internship";
    if (normalized === "contract" || normalized === "contractor" || normalized === "temporary") return "contract";
    if (normalized === "parttime") return "part-time";
    if (normalized === "full") return "full-time";
  }

  const titleText = title.toLowerCase();
  if (/\b(intern|internship)\b/.test(titleText)) return "internship";
  if (/\b(contractor|contract role|contract position)\b/.test(titleText)) return "contract";
  if (/\bpart[- ]time\b/.test(titleText)) return "part-time";
  if (/\bfull[- ]time\b/.test(titleText)) return "full-time";

  const descriptionText = description.toLowerCase();
  if (/\b(internship|intern role)\b/.test(descriptionText)) return "internship";
  if (/\b(contractor|contract role|contract position|freelance)\b/.test(descriptionText)) return "contract";
  if (/\bpart[- ]time\b/.test(descriptionText)) return "part-time";
  if (/\bfull[- ]time\b/.test(descriptionText)) return "full-time";
  return "unknown";
}

export function normalizeRemoteEligibility(
  workplaceType: string | null | undefined,
  location: string | null | undefined,
  description = "",
): RemoteEligibility {
  const explicit = (location ?? "").toLowerCase();
  const fallback = description.toLowerCase();
  const locationRemote = /\b(remote|work from home|distributed)\b/.test(explicit);
  const locationHybrid = /\bhybrid\b/.test(explicit);
  const locationOnsite = hasExplicitOfficeOnsite(explicit);
  const descriptionHybrid = /\bhybrid\b/.test(fallback);
  const descriptionOnsite = hasExplicitOfficeOnsite(fallback);

  if (locationHybrid) return "hybrid";
  if (locationRemote) return "remote";
  if (locationOnsite) return "onsite";
  if (descriptionHybrid && !locationRemote) return "hybrid";
  if (descriptionOnsite && !locationRemote) return "onsite";

  const workplace = (workplaceType ?? "").toLowerCase();
  if (workplace.includes("hybrid")) return "hybrid";
  if (workplace.includes("remote")) return "remote";
  if (workplace.includes("onsite") || workplace.includes("on-site") || workplace.includes("on site")) return "onsite";

  if (descriptionHybrid) return "hybrid";
  if (/\b(remote|work from home|distributed)\b/.test(fallback)) return "remote";
  if (descriptionOnsite) return "onsite";
  return "unknown";
}

function hasExplicitOfficeOnsite(text: string): boolean {
  return (
    /\b(fully on[- ]site|this is (?:a |an )?(?:fully )?on[- ]site|on[- ]site (?:position|role|job)|office[- ]based)\b/.test(
      text,
    ) || /\([^)]*on[- ]site[^)]*\)/.test(text)
  );
}

export type WorkplacePreference = "preferred" | "acceptable" | "ineligible" | "unknown";

export function workplacePreference(
  location: string | null,
  remote: RemoteEligibility,
): { preference: WorkplacePreference; rank: number } {
  const eligibility = locationEligibility(location, remote);
  if (eligibility === "does_not_meet") {
    return { preference: "ineligible", rank: -1 };
  }
  if (remote === "remote" && eligibility === "meets") {
    return { preference: "preferred", rank: 3 };
  }
  if (remote === "hybrid" && DC_AREA_PATTERN.test((location ?? "").toLowerCase())) {
    return { preference: "acceptable", rank: 2 };
  }
  if (remote === "onsite" && DC_AREA_PATTERN.test((location ?? "").toLowerCase())) {
    return { preference: "acceptable", rank: 1 };
  }
  if (eligibility === "meets" && remote === "unknown") {
    return { preference: "acceptable", rank: 1 };
  }
  return { preference: "unknown", rank: 0 };
}

export function extractSalary(
  structured: Partial<SalaryInfo> | null | undefined,
  text: string,
): SalaryInfo {
  if (structured && (structured.min != null || structured.max != null || structured.text)) {
    return {
      min: structured.min ?? null,
      max: structured.max ?? null,
      currency: structured.currency ?? "USD",
      interval: structured.interval ?? null,
      text: structured.text ?? formatSalary(structured.min ?? null, structured.max ?? null, structured.currency, structured.interval),
    };
  }

  const range = text.match(
    /\$\s?(\d{2,3}(?:,\d{3})+|\d+(?:\.\d+)?\s?[kK])\s*(?:-|–|to)\s*\$?\s?(\d{2,3}(?:,\d{3})+|\d+(?:\.\d+)?\s?[kK])/,
  );
  if (range?.[1] && range[2]) {
    const min = parseMoney(range[1]);
    const max = parseMoney(range[2]);
    return {
      min,
      max,
      currency: "USD",
      interval: /hour|hr\b/i.test(text) ? "hour" : "year",
      text: range[0],
    };
  }

  const hourly = text.match(/\$\s?(\d+(?:\.\d+)?)\s*(?:\/\s*hr|per hour|an hour)/i);
  if (hourly?.[1]) {
    const amount = Number(hourly[1]);
    return { min: amount, max: amount, currency: "USD", interval: "hour", text: hourly[0] };
  }

  return { min: null, max: null, currency: null, interval: null, text: null };
}

const DC_AREA_PATTERN =
  /\b(washington,?\s*d\.?c\.?|district of columbia|washington dc|dc metro|arlington|alexandria|bethesda|herndon|mclean|reston|tysons|fairfax|falls church|silver spring|rockville|gaithersburg|college park)\b/;
const US_PATTERN =
  /\b(united states|usa|u\.s\.a?\.?|us[- ]remote|remote[- ]us|continental us|remote,?\s*u\.?s\.?|us only|us based)\b|\(\s*us(?:\s*only)?\s*\)|\bremote\s*\(\s*us\b/i;
const NON_US_PATTERN =
  /\b(united kingdom|england|london|canada only|europe only|india|germany|australia|cambridge,\s*england)\b/;
const US_PLACE_PATTERN =
  /\b(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming|atlanta|austin|boston|chicago|denver|houston|miami|palo alto|san francisco|san mateo|san carlos|seattle|foster city)\b/;

export function locationEligibility(location: string | null, remote: RemoteEligibility, description = ""): EligibilityFlag {
  const explicit = (location ?? "").trim().toLowerCase();
  if (explicit) {
    if (DC_AREA_PATTERN.test(explicit)) {
      return "meets";
    }
    if (remote === "hybrid" || remote === "onsite") {
      return "does_not_meet";
    }
    if (remote === "remote") {
      if (NON_US_PATTERN.test(explicit) && !US_PATTERN.test(explicit) && !US_PLACE_PATTERN.test(explicit)) {
        return "does_not_meet";
      }
      if (US_PATTERN.test(explicit) || US_PLACE_PATTERN.test(explicit)) {
        return "meets";
      }
      return "unknown";
    }
    if (NON_US_PATTERN.test(explicit)) {
      return "does_not_meet";
    }
    return "unknown";
  }

  const explicitRemoteUs =
    /\b(remote(?:\s+(?:in|within|across))?\s+(?:the\s+)?(?:us|u\.s\.|usa|united states)|us[- ]remote|remote[- ]us)\b/.test(
      description.toLowerCase(),
    );
  if (remote === "remote" && explicitRemoteUs) {
    return "meets";
  }
  if (/\b(uk only|united kingdom only|canada only|europe only)\b/.test(description.toLowerCase())) {
    return "does_not_meet";
  }
  return "unknown";
}

export function employmentEligibility(
  employmentType: EmploymentType,
  allowed: Array<"full-time" | "contract" | "internship">,
): EligibilityFlag {
  if (employmentType === "unknown") {
    return "unknown";
  }
  if (employmentType === "part-time") {
    return allowed.includes("internship") || allowed.includes("contract") ? "unknown" : "does_not_meet";
  }
  return allowed.includes(employmentType) ? "meets" : "does_not_meet";
}

export function contentHash(parts: Array<string | null | undefined>): string {
  return createHash("sha256").update(parts.map((part) => part ?? "").join("\n")).digest("hex");
}

export function normalizeJobFields(input: {
  title: string;
  description?: string | null;
  location?: string | null;
  workplaceType?: string | null;
  employmentType?: string | null;
  salary?: Partial<SalaryInfo> | null;
  allowedEmploymentTypes?: Array<"full-time" | "contract" | "internship">;
}): NormalizedJobFields {
  const description = input.description?.trim() ? htmlToText(input.description) : null;
  const location = input.location?.trim() || null;
  const remoteEligibility = normalizeRemoteEligibility(input.workplaceType, location, description ?? "");
  const employmentType = normalizeEmploymentType(input.employmentType, input.title, description ?? "");
  const salary = extractSalary(input.salary, `${input.title} ${location ?? ""} ${description ?? ""}`);
  return {
    title: input.title.trim(),
    description,
    location,
    remoteEligibility,
    employmentType,
    salary,
    locationEligibility: locationEligibility(location, remoteEligibility, description ?? ""),
    employmentEligibility: employmentEligibility(
      employmentType,
      input.allowedEmploymentTypes ?? ["full-time", "contract", "internship"],
    ),
    contentHash: contentHash([input.title, description, location, employmentType, remoteEligibility]),
  };
}

function parseMoney(value: string): number {
  const compact = value.replace(/,/g, "").trim();
  if (/k$/i.test(compact)) {
    return Number(compact.slice(0, -1)) * 1000;
  }
  return Number(compact);
}

function formatSalary(
  min: number | null,
  max: number | null,
  currency: string | null | undefined,
  interval: string | null | undefined,
): string | null {
  if (min == null && max == null) {
    return null;
  }
  const unit = currency ?? "USD";
  const period = interval ?? "year";
  if (min != null && max != null) {
    return `${unit} ${min}–${max} / ${period}`;
  }
  if (min != null) {
    return `${unit} ${min}+ / ${period}`;
  }
  return `${unit} up to ${max} / ${period}`;
}
