export type CompanyType = "product" | "consultancy" | "staffing" | "enterprise" | "unknown";
export type Qualification = "primary" | "likely_primary" | "secondary" | "needs_research" | "outside_target";
export type Confidence = "high" | "medium" | "low";
export type FundingStageStatus = "current" | "historical" | "unknown";

export type CompanyEvidence = {
  field: string;
  value: string;
  sourceUrl: string | null;
  excerpt: string;
  confidence: Confidence;
  observedAt?: string | null;
};

export type FieldConfidences = {
  identity: Confidence;
  fundingStage: Confidence;
  headcount: Confidence;
  companyType: Confidence;
};

export type CompanyIntelligence = {
  name: string;
  website: string | null;
  description: string | null;
  industry: string | null;
  companyType: CompanyType;
  fundingStage: string | null;
  fundingStageStatus: FundingStageStatus;
  historicalFundingStage: string | null;
  employeeCount: number | null;
  employeeRange: string | null;
  foundingYear: number | null;
  ycAffiliation: "confirmed" | "unconfirmed" | "unknown";
  buildsAiProducts: boolean | null;
  founderContact: string | null;
  hiringContact: string | null;
  qualification: Qualification;
  confidence: Confidence;
  fieldConfidences: FieldConfidences;
  identityVerified: boolean;
  evidence: CompanyEvidence[];
};

type SourceText = {
  text: string;
  sourceUrl: string | null;
  confidence: Confidence;
  observedAt?: string | null;
};

type FieldCandidate = {
  value: string;
  sourceUrl: string | null;
  excerpt: string;
  confidence: Confidence;
  reliability: number;
  recency: number;
  historical: boolean;
};

const EARLY_STAGE = /\b(pre[- ]seed|seed(?:[- ]stage)?|series\s+a)\b/i;
const LATER_STAGE = /\b(series\s+[b-z]|late[- ]stage|growth[- ]stage|public(?:ly)? traded|ipo)\b/i;
const STAFFING =
  /\b((?:we are|we're|is) a (?:staffing|recruiting|recruitment) (?:agency|firm)|talent marketplace|we place engineers|contract staffing)\b/i;
const CONSULTANCY = /\b(consultanc(?:y|ies)|consulting company|software consulting|it services company|ai consulting)\b/i;
const ENTERPRISE =
  /\b((?:we are|we're|is) a (?:fortune 500|public|publicly traded|multinational) company|publicly traded|nasdaq|nyse|multinational corporation)\b/i;
const UNRELATED_MENTION =
  /\b(former|alum(?:ni|s)?|ex-)\b.{0,40}\b(employees?|engineers?)\b|\balums?\b/i;
const PRODUCT = /\b(our product|we build|\bbuilds\b|saas|platform for|product company|b2b software)\b/i;
const AI_PRODUCT =
  /\b(ai[- ]native|ai[- ]powered|generative ai|large language model|\bllm\b|machine learning product|artificial intelligence|ai agents?)\b/i;
const FOUNDING_ROLE = /\bfounding(?:\s+\w+){0,3}\s+(?:engineer|developer|architect|designer|scientist)\b|\bfounding engineer\b/i;
const EARLY_SIGNAL = /\b(early[- ]stage|very start|small team|founding team)\b/i;
const RECENT_ACCELERATOR = /\b(?:yc\s*)?[wsfx](?:25|26)\b|\b(?:y combinator|techstars|accelerator)\b.{0,40}\b(?:2025|2026)\b/i;
const HISTORICAL_FUNDING =
  /\b(?:raised|seed round|series\s+[a-z]\s+round|funded)\b.{0,50}\b(?:19|20)\d{2}\b|\b(?:19|20)\d{2}\b.{0,40}\b(?:seed|series\s+[a-z])\b|\b(?:seed|series\s+[a-z])\b.{0,20}\b(?:19|20)(?:1\d|2[0-4])\b/i;
const CURRENT_STAGE =
  /\b(?:we(?:'re| are)|currently|now)\b.{0,40}\b(?:pre[- ]seed|seed(?:[- ]stage)?|series\s+[a-z])\b|\b(?:pre[- ]seed|seed[- ]stage|post[- ]series\s+a)\b/i;

export function extractCompanyIntelligence(input: {
  name: string;
  website?: string | null;
  identityVerified?: boolean;
  texts: SourceText[];
  ycAffiliation?: "confirmed" | "unconfirmed" | "unknown";
  ycBatch?: string | null;
  storedStage?: string | null;
  storedSize?: string | null;
  storedIndustry?: string | null;
  founderContact?: string | null;
  hiringContact?: string | null;
  jobTitles?: string[];
}): CompanyIntelligence {
  const identityVerified = Boolean(input.identityVerified && input.website);
  const relevantTexts = input.texts.filter((item) =>
    textBelongsToCompany(item.text, input.name, identityVerified ? input.website : null),
  );
  const evidence: CompanyEvidence[] = [];
  const combined = relevantTexts.map((item) => item.text).join("\n");
  const titles = (input.jobTitles ?? []).join(" ");

  const stageCandidates = collectStageCandidates(relevantTexts, input.name, input.storedStage);
  const resolvedStage = resolveCandidates(stageCandidates.filter((item) => !item.historical));
  const historicalStage = resolveCandidates(stageCandidates.filter((item) => item.historical));
  const fundingStageStatus: FundingStageStatus = resolvedStage
    ? "current"
    : historicalStage
      ? "historical"
      : "unknown";
  const fundingStage = resolvedStage?.value ?? null;
  if (resolvedStage) {
    evidence.push(toEvidence("funding_stage", resolvedStage));
  }
  if (historicalStage) {
    evidence.push(toEvidence("historical_funding_stage", historicalStage));
  }

  const sizeCandidates = collectSizeCandidates(relevantTexts, input.storedSize);
  const resolvedSize = resolveCandidates(sizeCandidates);
  const size = resolvedSize ? parseResolvedSize(resolvedSize.value) : { employeeCount: null, employeeRange: null };
  if (resolvedSize) {
    evidence.push(toEvidence("employee_range", resolvedSize));
  }

  const foundingYear = extractFoundingYear(combined);
  if (foundingYear) {
    evidence.push({
      field: "founding_year",
      value: String(foundingYear),
      sourceUrl: relevantTexts[0]?.sourceUrl ?? null,
      excerpt: excerptAround(combined, String(foundingYear)),
      confidence: "medium",
    });
  }

  const typeCandidates = collectTypeCandidates(relevantTexts, size.employeeCount);
  const resolvedType = resolveCandidates(typeCandidates);
  const companyType = (resolvedType?.value as CompanyType | undefined) ?? classifyType(combined, size.employeeCount);
  if (companyType !== "unknown") {
    evidence.push(
      resolvedType
        ? toEvidence("company_type", resolvedType)
        : {
            field: "company_type",
            value: companyType,
            sourceUrl: relevantTexts[0]?.sourceUrl ?? null,
            excerpt: excerptAround(combined, companyType),
            confidence: "medium",
          },
    );
  }

  const buildsAiProducts = AI_PRODUCT.test(combined) ? true : null;
  if (buildsAiProducts) {
    evidence.push({
      field: "builds_ai_products",
      value: "true",
      sourceUrl: relevantTexts.find((item) => AI_PRODUCT.test(item.text))?.sourceUrl ?? null,
      excerpt: excerptAround(combined, "AI"),
      confidence: "medium",
    });
  }

  const ycAffiliation =
    input.ycAffiliation ?? (/\b(y combinator|yc[- ]backed|yc\s*[swfx]\d{2})\b/i.test(combined) ? "unconfirmed" : "unknown");
  if (ycAffiliation !== "unknown") {
    evidence.push({
      field: "yc_affiliation",
      value: ycAffiliation,
      sourceUrl: relevantTexts[0]?.sourceUrl ?? null,
      excerpt: excerptAround(combined, input.ycBatch ?? ycAffiliation),
      confidence: ycAffiliation === "confirmed" ? "high" : "medium",
    });
  }

  const qualification = classifyQualification({
    companyType,
    fundingStage,
    fundingStageStatus,
    employeeCount: size.employeeCount,
    buildsAiProducts,
    jobTitles: titles,
    ycBatch: input.ycBatch ?? null,
    ycAffiliation,
    text: `${combined}\n${titles}`,
  });

  const fieldConfidences: FieldConfidences = {
    identity: identityVerified ? "high" : input.website ? "medium" : "low",
    fundingStage: resolvedStage?.confidence ?? (historicalStage ? "low" : "low"),
    headcount: resolvedSize?.confidence ?? "low",
    companyType: companyType === "unknown" ? "low" : (resolvedType?.confidence ?? "medium"),
  };
  const confidence = overallConfidence(fieldConfidences, qualification);
  const description = relevantTexts.find((item) => item.text.trim().length >= 40)?.text.slice(0, 400) ?? null;

  return {
    name: input.name,
    website: identityVerified ? (input.website ?? null) : (input.website ?? null),
    description,
    industry: input.storedIndustry ?? inferIndustry(combined),
    companyType,
    fundingStage: normalizeStage(fundingStage),
    fundingStageStatus,
    historicalFundingStage: historicalStage ? normalizeStage(historicalStage.value) : null,
    employeeCount: size.employeeCount,
    employeeRange: size.employeeRange,
    foundingYear,
    ycAffiliation,
    buildsAiProducts,
    founderContact: input.founderContact ?? null,
    hiringContact: input.hiringContact ?? null,
    qualification,
    confidence,
    fieldConfidences,
    identityVerified,
    evidence,
  };
}

export function classifyQualification(input: {
  companyType: CompanyType;
  fundingStage: string | null;
  fundingStageStatus?: FundingStageStatus;
  employeeCount: number | null;
  buildsAiProducts: boolean | null;
  jobTitles?: string;
  ycBatch?: string | null;
  ycAffiliation?: "confirmed" | "unconfirmed" | "unknown";
  text?: string;
}): Qualification {
  if (input.companyType === "staffing") {
    return "outside_target";
  }
  if (input.companyType === "enterprise" || (input.employeeCount != null && input.employeeCount > 1000)) {
    return "outside_target";
  }

  const currentStage = input.fundingStageStatus === "historical" ? null : input.fundingStage;
  const early = Boolean(currentStage && EARLY_STAGE.test(currentStage));
  const later = Boolean(currentStage && LATER_STAGE.test(currentStage));
  const small = input.employeeCount != null && input.employeeCount >= 1 && input.employeeCount <= 100;
  const largerStartup = input.employeeCount != null && input.employeeCount > 100 && input.employeeCount <= 1000;
  const signals = earlyStageSignals(input);

  if (input.companyType === "consultancy") {
    return input.employeeCount != null && input.employeeCount > 1000 ? "outside_target" : "secondary";
  }
  if (later || largerStartup) {
    return "secondary";
  }
  if ((early || small) && input.companyType === "product") {
    return "primary";
  }
  if (signals && (input.companyType === "product" || input.companyType === "unknown")) {
    return "likely_primary";
  }
  if ((early || small) && input.companyType === "unknown") {
    return "likely_primary";
  }
  if (!currentStage && input.employeeCount == null) {
    return "needs_research";
  }
  if (input.companyType === "product" && !later) {
    return "needs_research";
  }
  return "needs_research";
}

export function isRecentAcceleratorBatch(batch: string | null | undefined, text = ""): boolean {
  return RECENT_ACCELERATOR.test(`${batch ?? ""} ${text}`);
}

function earlyStageSignals(input: {
  fundingStage: string | null;
  fundingStageStatus?: FundingStageStatus;
  employeeCount: number | null;
  jobTitles?: string;
  ycBatch?: string | null;
  text?: string;
}): boolean {
  const haystack = `${input.jobTitles ?? ""} ${input.text ?? ""} ${input.ycBatch ?? ""}`;
  const currentEarly =
    input.fundingStageStatus !== "historical" && Boolean(input.fundingStage && EARLY_STAGE.test(input.fundingStage));
  const small = input.employeeCount != null && input.employeeCount >= 1 && input.employeeCount <= 100;
  return (
    currentEarly ||
    small ||
    FOUNDING_ROLE.test(haystack) ||
    EARLY_SIGNAL.test(haystack) ||
    isRecentAcceleratorBatch(input.ycBatch, haystack)
  );
}

function collectStageCandidates(texts: SourceText[], companyName: string, storedStage?: string | null): FieldCandidate[] {
  const candidates: FieldCandidate[] = [];
  for (const item of texts) {
    for (const pattern of [/\bpublic(?:ly)? traded|nasdaq|nyse\b/i, LATER_STAGE, EARLY_STAGE]) {
      const match = item.text.match(pattern);
      if (!match?.[0] || match.index == null) {
        continue;
      }
      const window = item.text.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80);
      if (UNRELATED_MENTION.test(window)) {
        continue;
      }
      if (!(window.toLowerCase().includes(companyName.toLowerCase()) || item.confidence === "high")) {
        continue;
      }
      const historical =
        (HISTORICAL_FUNDING.test(window) || /\b(founded in (?:19|20)\d{2}|receive[d]? seed funding from y combinator)\b/i.test(item.text)) &&
        !CURRENT_STAGE.test(window);
      candidates.push({
        value: normalizeStage(match[0]) ?? match[0].toLowerCase(),
        sourceUrl: item.sourceUrl,
        excerpt: window.trim(),
        confidence: item.confidence,
        reliability: sourceReliability(item),
        recency: recencyScore(window, item.observedAt),
        historical,
      });
    }
  }
  const stored = normalizeStage(storedStage);
  if (stored && storedStage && !/^yc\s*[swfx]\d{2}$/i.test(storedStage)) {
    candidates.push({
      value: stored,
      sourceUrl: null,
      excerpt: storedStage,
      confidence: "medium",
      reliability: 2,
      recency: 1,
      historical: HISTORICAL_FUNDING.test(storedStage),
    });
  }
  return candidates;
}

function collectSizeCandidates(texts: SourceText[], storedSize?: string | null): FieldCandidate[] {
  const candidates: FieldCandidate[] = [];
  for (const item of texts) {
    const size = extractSize(item.text);
    if (size.employeeCount == null && !size.employeeRange) {
      continue;
    }
    candidates.push({
      value: size.employeeCount != null ? String(size.employeeCount) : (size.employeeRange ?? ""),
      sourceUrl: item.sourceUrl,
      excerpt: excerptAround(item.text, size.employeeRange ?? String(size.employeeCount)),
      confidence: item.confidence,
      reliability: sourceReliability(item),
      recency: recencyScore(item.text, item.observedAt),
      historical: false,
    });
  }
  const stored = parseSize(storedSize);
  if (stored.employeeCount != null || stored.employeeRange) {
    candidates.push({
      value: stored.employeeCount != null ? String(stored.employeeCount) : (stored.employeeRange ?? ""),
      sourceUrl: null,
      excerpt: storedSize ?? "",
      confidence: "medium",
      reliability: 2,
      recency: 1,
      historical: false,
    });
  }
  return candidates;
}

function collectTypeCandidates(texts: SourceText[], employeeCount: number | null): FieldCandidate[] {
  const candidates: FieldCandidate[] = [];
  for (const item of texts) {
    const type = classifyType(item.text, employeeCount);
    if (type === "unknown") {
      continue;
    }
    candidates.push({
      value: type,
      sourceUrl: item.sourceUrl,
      excerpt: excerptAround(item.text, type),
      confidence: item.confidence,
      reliability: sourceReliability(item),
      recency: recencyScore(item.text, item.observedAt),
      historical: false,
    });
  }
  return candidates;
}

function resolveCandidates(candidates: FieldCandidate[]): FieldCandidate | null {
  if (candidates.length === 0) {
    return null;
  }
  return [...candidates].sort((left, right) => {
    if (right.reliability !== left.reliability) return right.reliability - left.reliability;
    if (right.recency !== left.recency) return right.recency - left.recency;
    return confidenceRank(right.confidence) - confidenceRank(left.confidence);
  })[0] ?? null;
}

function sourceReliability(item: SourceText): number {
  const url = item.sourceUrl ?? "";
  if (/news\.ycombinator\.com|greenhouse\.io|lever\.co|ashbyhq\.com/i.test(url) || item.confidence === "high") {
    return 3;
  }
  if (/wikipedia\.org|sec\.gov/i.test(url)) {
    return 3;
  }
  if (/techcrunch\.com|reuters\.com|bloomberg\.com/i.test(url)) {
    return 2;
  }
  if (/tracxn\.com|pitchbook\.com|crunchbase\.com|dealroom\.co|prospeo\.io/i.test(url)) {
    return 1;
  }
  return item.confidence === "medium" ? 2 : 1;
}

function recencyScore(text: string, observedAt?: string | null): number {
  const years = [...text.matchAll(/\b(20\d{2})\b/g)].map((match) => Number(match[1]));
  const latest = years.length > 0 ? Math.max(...years) : 0;
  const observed = observedAt ? Date.parse(observedAt) : 0;
  return latest * 1_000_000_000_000 + (Number.isFinite(observed) ? observed : 0);
}

function confidenceRank(value: Confidence): number {
  return value === "high" ? 3 : value === "medium" ? 2 : 1;
}

function toEvidence(field: string, candidate: FieldCandidate): CompanyEvidence {
  return {
    field,
    value: candidate.value,
    sourceUrl: candidate.sourceUrl,
    excerpt: candidate.excerpt,
    confidence: candidate.confidence,
  };
}

function classifyType(text: string, employeeCount: number | null): CompanyType {
  if (STAFFING.test(text)) return "staffing";
  if (ENTERPRISE.test(text) || (employeeCount != null && employeeCount > 1000)) return "enterprise";
  if (CONSULTANCY.test(text)) return "consultancy";
  if (PRODUCT.test(text)) return "product";
  return "unknown";
}

function extractSize(text: string): { employeeCount: number | null; employeeRange: string | null } {
  const labeledRange = text.match(/\bemployees?\s*[:·-]\s*(\d{1,3}(?:,\d{3})+|\d{1,4})\s*[-–]\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\b/i);
  if (labeledRange?.[1] && labeledRange[2] && isPlausibleHeadcount(parseCount(labeledRange[2]))) {
    return { employeeCount: parseCount(labeledRange[2]), employeeRange: `${parseCount(labeledRange[1])}-${parseCount(labeledRange[2])}` };
  }
  const labeled = text.match(/\bemployees?\s*[:·-]\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\b/i);
  if (labeled?.[1] && isPlausibleHeadcount(parseCount(labeled[1]))) {
    const count = parseCount(labeled[1]);
    return { employeeCount: count, employeeRange: rangeFor(count) };
  }
  const team = text.match(/\b(?:team of(?: more than)?|we(?:'re| are) a(?: ~)?team of)\s*~?(\d{1,3}(?:,\d{3})+|\d{1,4})\+?\b/i);
  if (team?.[1] && isPlausibleHeadcount(parseCount(team[1]))) {
    const count = parseCount(team[1]);
    return { employeeCount: count, employeeRange: rangeFor(count) };
  }
  const spanned = text.match(/\b(\d{1,3}(?:,\d{3})+|\d{1,5})\s+to\s+(\d{1,3}(?:,\d{3})+|\d{1,5})\s+employees\b/i);
  if (spanned?.[1] && spanned[2]) {
    const min = parseCount(spanned[1]);
    const max = parseCount(spanned[2]);
    if (isPlausibleHeadcount(max) && max / Math.max(min, 1) <= 5) {
      return { employeeCount: max, employeeRange: `${min}-${max}` };
    }
    return { employeeCount: null, employeeRange: `${min}-${max}` };
  }
  const personTeam = text.match(/~?\s*(\d{1,4})\s*[- ]person(?:\s+post[- ]series\s+[a-z])?\s+team\b/i);
  if (personTeam?.[1] && isPlausibleHeadcount(Number(personTeam[1]))) {
    const count = Number(personTeam[1]);
    return { employeeCount: count, employeeRange: rangeFor(count) };
  }
  const range = text.match(/\b(\d{1,4})\s*[-–]\s*(\d{1,5})\s*employees\b/i);
  if (range?.[1] && range[2] && isPlausibleHeadcount(Number(range[2]))) {
    return { employeeCount: Number(range[2]), employeeRange: `${range[1]}-${range[2]}` };
  }
  const employees = text.match(/(?<![\d,])(\d{1,3}(?:,\d{3})+|\d{1,5})\s*(?:\+|plus)?\s*(?:employees|person team)\b/i);
  if (employees?.[1] && isPlausibleHeadcount(parseCount(employees[1]))) {
    const count = parseCount(employees[1]);
    return { employeeCount: count, employeeRange: rangeFor(count) };
  }
  return { employeeCount: null, employeeRange: null };
}

function parseCount(value: string): number {
  return Number(value.replace(/,/g, ""));
}

function isPlausibleHeadcount(count: number): boolean {
  return Number.isFinite(count) && count > 0 && count < 100000 && (count < 1900 || count > 2100);
}

function parseSize(value: string | null | undefined): { employeeCount: number | null; employeeRange: string | null } {
  if (!value) return { employeeCount: null, employeeRange: null };
  const count = Number(value);
  if (Number.isFinite(count) && count > 0) {
    return { employeeCount: count, employeeRange: rangeFor(count) };
  }
  return extractSize(value);
}

function parseResolvedSize(value: string): { employeeCount: number | null; employeeRange: string | null } {
  const range = value.match(/^(\d{1,4})\s*[-–]\s*(\d{1,5})\+?$/);
  if (range?.[2] && isPlausibleHeadcount(Number(range[2]))) {
    return { employeeCount: Number(range[2]), employeeRange: `${range[1]}-${range[2]}` };
  }
  if (/^\d+\+$/.test(value) && isPlausibleHeadcount(Number(value.replace("+", "")))) {
    const count = Number(value.replace("+", ""));
    return { employeeCount: count, employeeRange: rangeFor(count) };
  }
  return parseSize(value);
}

function rangeFor(count: number): string {
  if (count <= 10) return "1-10";
  if (count <= 50) return "11-50";
  if (count <= 100) return "51-100";
  if (count <= 250) return "101-250";
  if (count <= 1000) return "251-1000";
  return "1000+";
}

function extractFoundingYear(text: string): number | null {
  const match = text.match(/\b(?:founded|established|started)\s+(?:in\s+)?((?:19|20)\d{2})\b/i);
  return match?.[1] ? Number(match[1]) : null;
}

function normalizeStage(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/^yc\s*[swfx]\d{2}$/i.test(value)) {
    return null;
  }
  if (/\b(public(?:ly)? traded|nasdaq|nyse)\b/i.test(value)) {
    return "public";
  }
  return value.toLowerCase();
}

function inferIndustry(text: string): string | null {
  if (/\b(health|clinical|biotech)\b/i.test(text)) return "health";
  if (/\b(fintech|payments|credit)\b/i.test(text)) return "fintech";
  if (/\b(security|cyber)\b/i.test(text)) return "security";
  if (AI_PRODUCT.test(text)) return "artificial intelligence";
  if (/\b(developer tools|devtools|infrastructure)\b/i.test(text)) return "developer tools";
  return null;
}

function textBelongsToCompany(text: string, name: string, website: string | null | undefined): boolean {
  const haystack = text.toLowerCase();
  const domain = website?.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  if (domain && haystack.includes(domain.toLowerCase())) {
    return true;
  }
  if (!haystack.includes(name.toLowerCase())) {
    return false;
  }
  return !UNRELATED_MENTION.test(text);
}

function excerptAround(text: string, needle: string): string {
  const index = text.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) {
    return text.slice(0, 180);
  }
  return text.slice(Math.max(0, index - 60), index + needle.length + 80).trim();
}

function overallConfidence(fields: FieldConfidences, qualification: Qualification): Confidence {
  if (qualification === "needs_research") {
    return fields.identity === "high" ? "medium" : "low";
  }
  if (fields.identity === "high" && (fields.fundingStage === "high" || fields.headcount === "high" || fields.companyType === "high")) {
    return "high";
  }
  if (fields.identity !== "low" || fields.companyType !== "low") {
    return "medium";
  }
  return "low";
}
