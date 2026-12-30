import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCandidateProfile, type CandidateProfile } from "./getCandidateProfile.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const MATCHING_PROFILE_VERSION = "career-intent-3b-v3";

export const PRD_CANDIDATE_PROFILE: CandidateProfile = {
  targetRoles: [
    "Forward Deployed Engineer",
    "Product Engineer",
    "Applied AI Engineer",
    "Software Engineer",
  ],
  preferences: {
    workplace: "US remote preferred; Washington, DC metro hybrid or fully on-site acceptable",
    location: "United States",
    companyStages: ["Pre-seed", "Seed", "Series A"],
    employeeRange: "1-100",
    industries: ["AI", "developer tools", "B2B SaaS"],
  },
  evidence: [
    {
      built: "Full-stack product engineering with TypeScript, React, React Native, GraphQL, and Node.js",
      technologies: ["TypeScript", "React", "React Native", "GraphQL", "Node.js"],
      setting: "professional",
      timeframe: "stated in Career Radar PRD",
    },
    {
      built: "Product ownership, customer collaboration, consulting, and technical education",
      technologies: ["product ownership", "customer collaboration", "consulting", "technical education"],
      setting: "professional",
      timeframe: "stated in Career Radar PRD",
    },
  ],
};

export function loadMatchingProfile(profilePath = join(repoRoot, "profile.json")): {
  profile: CandidateProfile;
  version: string;
  source: "profile.json";
} {
  if (!existsSync(profilePath)) {
    throw new Error("A real profile.json is required for job matching. The fictional example profile is not used.");
  }
  return {
    profile: getCandidateProfile(profilePath),
    version: MATCHING_PROFILE_VERSION,
    source: "profile.json",
  };
}
