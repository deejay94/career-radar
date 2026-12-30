import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";

const PROFILE_FILENAME = "profile.example.json";

const candidateProfilePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  PROFILE_FILENAME,
);

const nonEmptyString = z.string().min(1);

const evidenceSchema = z.strictObject({
  built: nonEmptyString,
  technologies: z.array(nonEmptyString).min(1),
  setting: z.enum(["professional", "personal"]),
  timeframe: nonEmptyString,
  category: z
    .enum(["professional_experience", "personal_project", "transferable_skill", "developing_proficiency"])
    .optional(),
  proficiency: z.enum(["demonstrated", "developing"]).optional(),
});

const candidateProfileSchema = z.strictObject({
  targetRoles: z.array(nonEmptyString).min(1),
  preferences: z.strictObject({
    workplace: nonEmptyString,
    location: nonEmptyString,
    minimumBasePay: z.number().int().nonnegative().optional(),
    companyStages: z.array(nonEmptyString).optional(),
    employeeRange: nonEmptyString.optional(),
    industries: z.array(nonEmptyString).optional(),
    workplacePriority: z.array(nonEmptyString).optional(),
  }),
  background: z
    .strictObject({
      softwareEngineeringExperience: nonEmptyString.optional(),
      teachingMentoringExperience: nonEmptyString.optional(),
      education: nonEmptyString.optional(),
      workAuthorization: nonEmptyString.optional(),
      travel: nonEmptyString.optional(),
    })
    .optional(),
  careerIntentions: z
    .strictObject({
      primaryGoals: z.array(nonEmptyString).min(1),
      steppingStones: z.array(nonEmptyString).optional(),
      openTo: z.array(nonEmptyString).optional(),
      priorities: z.array(nonEmptyString).optional(),
      scoringNotes: z.array(nonEmptyString).optional(),
    })
    .optional(),
  evidence: z.array(evidenceSchema).min(1),
});

export type CandidateProfile = z.infer<typeof candidateProfileSchema>;

export class CandidateProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CandidateProfileError";
  }
}

function formatPath(path: PropertyKey[]): string {
  if (path.length === 0) {
    return "profile";
  }

  return path.map((segment) => String(segment)).join(".");
}

// Issue messages and input values can echo the file. Report only the path and expected shape.
function describeIssue(issue: z.ZodIssue): string {
  const path = formatPath(issue.path);

  switch (issue.code) {
    case "invalid_type":
      return `Candidate profile is invalid at ${path}: expected ${issue.expected}.`;
    case "unrecognized_keys":
      return `Candidate profile is invalid at ${path}: unexpected field ${issue.keys.join(", ")}.`;
    case "invalid_value":
      return `Candidate profile is invalid at ${path}: expected ${issue.values.join(" or ")}.`;
    case "too_small":
      if (issue.origin === "array") {
        return `Candidate profile is invalid at ${path}: expected at least one entry.`;
      }
      if (issue.origin === "number" || issue.origin === "int") {
        return `Candidate profile is invalid at ${path}: expected a non-negative integer.`;
      }
      return `Candidate profile is invalid at ${path}: expected a non-empty value.`;
    default:
      return `Candidate profile is invalid at ${path}.`;
  }
}

function invalidProfileMessage(issues: z.ZodIssue[], filename: string): string {
  if (issues.length === 0) {
    return `Candidate profile file has an invalid shape (${filename}).`;
  }

  return issues.map(describeIssue).join("\n");
}

function readProfileFile(profilePath: string): unknown {
  const filename = basename(profilePath);
  let text: string;
  try {
    text = readFileSync(profilePath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code === "ENOENT") {
      throw new CandidateProfileError(`Candidate profile file is missing (${filename}).`);
    }
    throw new CandidateProfileError(`Candidate profile file could not be read (${filename}).`);
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CandidateProfileError(`Candidate profile file is not valid JSON (${filename}).`);
  }
}

export function getCandidateProfile(profilePath = candidateProfilePath): CandidateProfile {
  const parsed = candidateProfileSchema.safeParse(readProfileFile(profilePath));
  if (!parsed.success) {
    throw new CandidateProfileError(
      invalidProfileMessage(parsed.error.issues, basename(profilePath)),
    );
  }
  return parsed.data;
}
