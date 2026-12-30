import { isRelevantEngineeringJob } from "./roleRelevance.js";
import {
  contentHash,
  locationEligibility,
  normalizeRemoteEligibility,
  type EligibilityFlag,
  type RemoteEligibility,
} from "./normalizeJob.js";
import type { StoredJob } from "./persistJobs.js";

export type SplitOpportunity = StoredJob & {
  parentJobId: number;
  splitKey: string;
};

const NON_ENGINEERING_ROLE =
  /\b(designer|growth|community|copywriter|content manager|business development|sales|product manager|recruiter)\b/i;

export function expandEvaluationJobs(jobs: StoredJob[], targetRoles: string[] = []): SplitOpportunity[] {
  return jobs.flatMap((job) => splitJobOpportunities(job, targetRoles));
}

export function splitJobOpportunities(job: StoredJob, targetRoles: string[] = []): SplitOpportunity[] {
  const roles = extractRoleSections(job);
  if (roles.length < 2) {
    return [asOpportunity(job, job.title, job.description, job.location, "original")];
  }
  const engineering = roles.filter((role) => isEngineeringRole(role.title, targetRoles));
  const selected = engineering.length > 0 ? engineering : roles;
  if (selected.length < 2 && selected[0]?.title === job.title) {
    return [asOpportunity(job, job.title, job.description, job.location, "original")];
  }
  return selected.map((role) =>
    asOpportunity(
      job,
      role.title,
      role.description,
      role.location ?? job.location,
      slug(role.title),
    ),
  );
}

type RoleSection = {
  title: string;
  description: string;
  location: string | null;
};

function extractRoleSections(job: StoredJob): RoleSection[] {
  const text = `${job.title}\n${job.description ?? ""}`;
  const numbered = extractNumberedRoles(job, text);
  if (numbered.length >= 2) {
    return numbered;
  }
  const bulleted = extractBulletedRoles(job, text);
  if (bulleted.length >= 2) {
    return bulleted;
  }
  const named = extractNamedStackRoles(job, text);
  if (named.length >= 2) {
    return named;
  }
  return [];
}

function extractNumberedRoles(job: StoredJob, text: string): RoleSection[] {
  const matches = [...text.matchAll(/(?:^|\n|\*)\s*(\d+)\.\s*\*?([^:*\n]+?)\*?\s*:\s*\*?([^*\n]+)/g)];
  if (matches.length < 2) {
    return [];
  }
  return matches.map((match) => {
    const title = cleanTitle(match[2] ?? "");
    const details = (match[3] ?? "").trim();
    return {
      title,
      location: job.location,
      description: `${job.companyName} is hiring a ${title}. ${details} ${sharedContext(job)}`.trim(),
    };
  });
}

function extractBulletedRoles(job: StoredJob, text: string): RoleSection[] {
  const piped = [...text.matchAll(/(?:^|\n|\s)-\s+([^|\n]+?)\s*\|\s*([^|\n]+?)(?:\s*\|\s*(https?:\/\/\S+))?(?=\s+-\s+|$)/g)]
    .map((match) => ({
      title: cleanTitle(match[1] ?? ""),
      location: (match[2] ?? "").trim(),
      url: match[3] ?? job.applicationUrl,
    }))
    .filter((role) => role.title.length > 2 && role.location.length > 1 && looksLikeRoleTitle(role.title));
  if (piped.length >= 2) {
    return piped.map((role) => ({
      title: role.title,
      location: role.location,
      description: `${job.companyName} is hiring a ${role.title}. Location: ${role.location}. Apply: ${role.url}. ${sharedContext(job)}`.trim(),
    }));
  }

  const openRoles = text.match(/open roles:\s*([\s\S]+)/i)?.[1] ?? "";
  const listed = openRoles
    .split(/\s+-\s+/)
    .map((part) => part.replace(/\s+apply at:.*$/i, "").trim())
    .filter((part) => part.length > 8 && looksLikeRoleTitle(part));
  if (listed.length >= 2) {
    return listed.map((part) => {
      const locationMatch = part.match(/\(([^)]+)\)\s*$/);
      const title = cleanTitle(part.replace(/\s*\([^)]+\)\s*$/, ""));
      const location = locationMatch?.[1] ?? job.location;
      return {
        title,
        location,
        description: `${job.companyName} is hiring a ${title}. Location: ${location ?? "unknown"}. ${sharedContext(job)}`.trim(),
      };
    });
  }

  const twoRoles = text.match(/two roles:\s*(.+?)(?:\s*\|\s*REMOTE|\s*$)/i)?.[1];
  if (twoRoles?.includes("+")) {
    return twoRoles.split(/\s+\+\s+/).map((part) => {
      const title = cleanTitle(part);
      return {
        title,
        location: job.location,
        description: `${job.companyName} is hiring a ${title}. ${sharedContext(job)}`.trim(),
      };
    });
  }
  return [];
}

function extractNamedStackRoles(job: StoredJob, text: string): RoleSection[] {
  const matches = [
    ...text.matchAll(
      /The ([A-Z][^.(]{3,80}?)\s*\(([^)]+)\)\s+will\s+([^.]+\.)/g,
    ),
  ];
  if (matches.length < 2) {
    return [];
  }
  return matches.map((match) => {
    const title = `${cleanTitle(match[1] ?? "")} (${(match[2] ?? "").trim()})`;
    return {
      title,
      location: job.location,
      description: `${job.companyName} is hiring a ${title}. ${(match[3] ?? "").trim()} ${sharedContext(job)}`.trim(),
    };
  });
}

function looksLikeRoleTitle(title: string): boolean {
  return /\b(engineer|developer|designer|manager|scientist|specialist|lead|architect|intern|fde|product)\b/i.test(title);
}

function isEngineeringRole(title: string, targetRoles: string[]): boolean {
  if (NON_ENGINEERING_ROLE.test(title) && !/\bengineer|developer\b/i.test(title)) {
    return false;
  }
  return isRelevantEngineeringJob({ title }, targetRoles) || /\b(engineer|developer)\b/i.test(title);
}

function asOpportunity(
  job: StoredJob,
  title: string,
  description: string | null,
  location: string | null,
  splitKey: string,
): SplitOpportunity {
  const remoteEligibility: RemoteEligibility = normalizeRemoteEligibility(job.remoteEligibility, location, description ?? "");
  const nextLocationEligibility: EligibilityFlag = locationEligibility(location, remoteEligibility, description ?? "");
  return {
    ...job,
    parentJobId: job.id,
    splitKey,
    title,
    description,
    location,
    remoteEligibility,
    locationEligibility: nextLocationEligibility,
    contentHash: contentHash([job.contentHash, title, description, location, remoteEligibility]),
  };
}

function sharedContext(job: StoredJob): string {
  return [job.description ?? "", job.location ? `Original location: ${job.location}.` : ""]
    .filter(Boolean)
    .join(" ");
}

function cleanTitle(value: string): string {
  return value.replace(/^[-–]\s*/, "").replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "role";
}
