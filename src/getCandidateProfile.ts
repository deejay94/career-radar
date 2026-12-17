import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
});

const candidateProfileSchema = z.strictObject({
  targetRoles: z.array(nonEmptyString).min(1),
  preferences: z.strictObject({
    workplace: nonEmptyString,
    location: nonEmptyString,
    minimumBasePay: z.number().int().nonnegative().optional(),
  }),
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

function invalidProfileMessage(issues: z.ZodIssue[]): string {
  if (issues.length === 0) {
    return `Candidate profile file has an invalid shape (${PROFILE_FILENAME}).`;
  }

  return issues.map(describeIssue).join("\n");
}

function readProfileFile(): unknown {
  let text: string;
  try {
    text = readFileSync(candidateProfilePath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code === "ENOENT") {
      throw new CandidateProfileError(
        `Candidate profile file is missing (${PROFILE_FILENAME}).`,
      );
    }
    throw new CandidateProfileError(
      `Candidate profile file could not be read (${PROFILE_FILENAME}).`,
    );
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CandidateProfileError(
      `Candidate profile file is not valid JSON (${PROFILE_FILENAME}).`,
    );
  }
}

export function getCandidateProfile(): CandidateProfile {
  const parsed = candidateProfileSchema.safeParse(readProfileFile());
  if (!parsed.success) {
    throw new CandidateProfileError(invalidProfileMessage(parsed.error.issues));
  }
  return parsed.data;
}
