import type { CandidateProfile } from "./getCandidateProfile.js";
import type { StoredJob } from "./persistJobs.js";

export type EvidenceRef = {
  source: "profile" | "job";
  excerpt: string;
};

export type EvidenceClaim = {
  claim: string;
  evidence: EvidenceRef[];
};

export type QualificationGap = {
  claim: string;
  kind: "confirmed_gap" | "missing_information";
  evidence: EvidenceRef[];
};

const TECHNOLOGY_PATTERN =
  /\b(golang|python|java|javascript|typescript|react native|react|vue(?:\.js)?|node(?:\.js)?|graphql|elixir|rust|kotlin|swift|ruby|php|c\+\+|c#|langchain|rag|postgres(?:ql)?|playwright|jest|aws|kubernetes|docker|next\.js|sql)\b|(?:\bGo\b)/g;

export function validateEvaluationEvidence(
  evaluation: {
    matchingQualifications: EvidenceClaim[];
    qualificationGaps: QualificationGap[];
    transferableSkills: EvidenceClaim[];
    careerBenefits: EvidenceClaim[];
    reasonsToApply: EvidenceClaim[];
    candidateFit: { excerpts: string[] };
    fdeAlignment: { excerpts: string[] };
    productAlignment: { excerpts: string[] };
    aiAlignment: { excerpts: string[] };
  },
  job: StoredJob,
  profile: CandidateProfile,
): string[] {
  const errors: string[] = [];
  const profileText = profileCorpus(profile);
  const demonstratedText = demonstratedProfileCorpus(profile);
  const jobText = jobCorpus(job);

  for (const claim of evaluation.matchingQualifications) {
    errors.push(...requireSource(claim, "profile", profileText, "matching qualification"));
    errors.push(...unsupportedTechnologies(claim.claim, demonstratedText, profileText));
  }
  for (const claim of evaluation.transferableSkills) {
    errors.push(...requireSource(claim, "profile", profileText, "transferable skill"));
  }
  for (const claim of evaluation.careerBenefits) {
    errors.push(...requireSource(claim, "job", jobText, "career benefit"));
  }
  for (const claim of evaluation.reasonsToApply) {
    errors.push(...requireSource(claim, "job", jobText, "reason to apply"));
  }
  for (const gap of evaluation.qualificationGaps) {
    if (gap.kind === "confirmed_gap") {
      if (gap.evidence.length === 0) {
        errors.push(`Confirmed gap "${gap.claim}" is missing evidence.`);
      }
      for (const ref of gap.evidence) {
        const corpus = ref.source === "profile" ? profileText : jobText;
        if (!excerptFound(ref.excerpt, corpus)) {
          errors.push(`Confirmed gap "${gap.claim}" cites unsupported ${ref.source} evidence.`);
        }
      }
    } else if (gap.kind !== "missing_information") {
      errors.push(`Gap "${gap.claim}" must distinguish missing information from a confirmed gap.`);
    }
  }

  for (const [label, excerpts, corpus] of [
    ["candidate fit", evaluation.candidateFit.excerpts, `${profileText} ${jobText}`],
    ["FDE alignment", evaluation.fdeAlignment.excerpts, jobText],
    ["product alignment", evaluation.productAlignment.excerpts, jobText],
    ["AI alignment", evaluation.aiAlignment.excerpts, jobText],
  ] as const) {
    for (const excerpt of excerpts) {
      if (excerpt.trim() && !excerptFound(excerpt, corpus)) {
        errors.push(`${label} excerpt is not present in the cited source text.`);
      }
    }
  }

  return errors;
}

function requireSource(claim: EvidenceClaim, source: "profile" | "job", corpus: string, label: string): string[] {
  const errors: string[] = [];
  if (!claim.claim.trim()) {
    errors.push(`${label} claim is empty.`);
  }
  const refs = claim.evidence.filter((item) => item.source === source);
  if (refs.length === 0) {
    errors.push(`${label} "${claim.claim}" must cite ${source} evidence.`);
    return errors;
  }
  for (const ref of refs) {
    if (!excerptFound(ref.excerpt, corpus)) {
      errors.push(`${label} "${claim.claim}" cites a ${source} excerpt that is not in the source.`);
    }
  }
  return errors;
}

function unsupportedTechnologies(claim: string, demonstratedText: string, profileText: string): string[] {
  const errors: string[] = [];
  const mentions = claim.match(TECHNOLOGY_PATTERN) ?? [];
  for (const mention of mentions) {
    const token = mention.toLowerCase();
    const aliases = technologyAliases(token);
    const inProfile = aliases.some((alias) => new RegExp(`\\b${escapeRegExp(alias)}\\b`, "i").test(profileText));
    const demonstrated = aliases.some((alias) => new RegExp(`\\b${escapeRegExp(alias)}\\b`, "i").test(demonstratedText));
    if (!inProfile) {
      errors.push(`Qualification claim "${claim}" cites ${mention} without candidate-profile evidence.`);
    } else if (!demonstrated && /\b(experience|experienced|proficient|expert|built|shipped)\b/i.test(claim)) {
      errors.push(`Qualification claim "${claim}" treats developing-only ${mention} as demonstrated experience.`);
    }
  }
  return errors;
}

function technologyAliases(token: string): string[] {
  if (token === "go" || token === "golang") return ["go", "golang"];
  if (token === "vue" || token === "vue.js") return ["vue", "vue.js"];
  if (token === "node" || token === "node.js") return ["node", "node.js"];
  if (token === "postgres" || token === "postgresql") return ["postgres", "postgresql"];
  return [token];
}

function profileCorpus(profile: CandidateProfile): string {
  return [
    profile.background?.softwareEngineeringExperience,
    profile.background?.teachingMentoringExperience,
    profile.background?.education,
    profile.background?.workAuthorization,
    profile.background?.travel,
    ...profile.evidence.flatMap((item) => [item.built, item.timeframe, ...item.technologies]),
  ]
    .filter(Boolean)
    .join(" ");
}

function demonstratedProfileCorpus(profile: CandidateProfile): string {
  return profile.evidence
    .filter((item) => item.proficiency !== "developing" && item.category !== "developing_proficiency")
    .flatMap((item) => [item.built, ...item.technologies])
    .join(" ");
}

function jobCorpus(job: StoredJob): string {
  return [job.companyName, job.title, job.location, job.description, job.salaryText].filter(Boolean).join(" ");
}

function excerptFound(excerpt: string, corpus: string): boolean {
  const needle = normalize(excerpt);
  const haystack = normalize(corpus);
  if (needle.length < 4) {
    return false;
  }
  if (haystack.includes(needle)) {
    return true;
  }
  if (needle.length < 8) {
    return false;
  }
  const tokens = needle.split(" ").filter((token) => token.length > 2);
  if (tokens.length >= 6) {
    for (let index = 0; index <= tokens.length - 6; index += 1) {
      if (haystack.includes(tokens.slice(index, index + 6).join(" "))) {
        return true;
      }
    }
  }
  const distinctive = tokens.filter((token) => token.length > 3);
  if (distinctive.length === 0) {
    return false;
  }
  const overlap = distinctive.filter((token) => haystack.includes(token)).length / distinctive.length;
  if (overlap >= 0.7) {
    return true;
  }
  return workplaceExcerptSupported(needle, haystack);
}

function workplaceExcerptSupported(excerpt: string, corpus: string): boolean {
  if (excerpt.length > 80) {
    return false;
  }
  for (const workplace of ["remote", "hybrid", "onsite", "on site"]) {
    if (excerpt.includes(workplace) && corpus.includes(workplace)) {
      return true;
    }
  }
  return false;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9+#.]+/g, " ").replace(/\s+/g, " ").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
