import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { CandidateProfileError, getCandidateProfile } from "./getCandidateProfile.js";
import {
  CompanyError,
  getCompany,
  getCompanyInputSchema,
  saveCompany,
  saveCompanyInputSchema,
  searchLiveStartups,
  searchStartups,
  searchStartupsQuerySchema,
} from "./companies.js";
import { JobSearchError, searchJobs, searchQuerySchema } from "./searchJobs.js";
import { RadarDatabaseError } from "./radarDb.js";
import { SaveJobError, saveJob, saveJobInputSchema } from "./saveJob.js";
import { searchCompanyJobs, searchCompanyJobsInputSchema } from "./searchCompanyJobs.js";
import { ContactError, saveContact, saveContactInputSchema, searchContactsLive, searchContactsQuerySchema } from "./contacts.js";
import {
  getOutreachContext,
  outreachContextInputSchema,
  OutreachError,
  saveOutreachDraft,
  saveOutreachDraftInputSchema,
} from "./outreach.js";
import { listReviewQueue } from "./reviewQueue.js";
const emptyObjectSchema = z.strictObject({});

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function errorResult(error: unknown) {
  const message =
    error instanceof CandidateProfileError ||
    error instanceof JobSearchError ||
    error instanceof SaveJobError ||
    error instanceof CompanyError ||
    error instanceof RadarDatabaseError ||
    error instanceof ContactError ||
    error instanceof OutreachError
      ? error.message
      : "Tool call failed.";

  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function createServer(): McpServer {
  const server = new McpServer({ name: "career-radar", version: "1.0.0" });

  server.registerTool(
    "get_candidate_profile",
    {
      description:
        "Read the candidate profile. Returns target roles, preferences, and evidence of past work.",
      inputSchema: emptyObjectSchema,
    },
    async () => {
      try {
        return jsonResult(getCandidateProfile());
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "search_startups",
    {
      description:
        "Search saved companies, the fictional catalog, and Hacker News Who's Hiring through the official API. YC is recorded as restricted because its terms prohibit scraping. Optional query, industry, stage, and source filters narrow the list. source=catalog keeps the search local. The limit caps how many companies return, up to 20. Unknown funding, stage, or size stays null. A failed live source is an error, not an empty result.",
      inputSchema: searchStartupsQuerySchema,
    },
    async (query) => {
      try {
        return jsonResult(query.source === "catalog" ? searchStartups(query) : await searchLiveStartups(query));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_company",
    {
      description:
        "Retrieve one persisted company by id, including sourced evidence, fit rationale, unknowns, and review status.",
      inputSchema: getCompanyInputSchema,
    },
    async ({ id }) => {
      try {
        return jsonResult(getCompany(id));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "save_company",
    {
      description:
        "Save one company and its evidence. Companies are deduplicated by canonical domain. A second save of the same domain returns already_saved, keeps the first fit assessment and review status, and can fill previously unknown fields. Missing funding, stage, or size must stay null.",
      inputSchema: saveCompanyInputSchema,
    },
    async (input) => {
      try {
        return jsonResult(saveCompany(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "search_jobs",
    {
      description:
        "Search Jobicy and Remotive for roles posted in the last 48 hours that match the watched titles and say remote, Washington, DC, or the United States. Title words are optional and must all appear in the title. Optional company filters listings by employer name. The limit caps how many listings return. Each listing has a stable key.",
      inputSchema: searchQuerySchema,
    },
    async (query) => {
      try {
        return jsonResult(await searchJobs(query));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "search_company_jobs",
    {
      description:
        "Search permitted sources for openings at one persisted company. Returns confirmed_matching_openings, no_matching_openings, or incomplete. A failed source is an error, not proof the company is not hiring. Optional greenhouseBoard uses the documented Greenhouse Job Board API. Optional leverSite uses the documented Lever postings API. Hacker News Who's Hiring is checked through the official API unless includeHackerNews is false.",
      inputSchema: searchCompanyJobsInputSchema,
    },
    async (input) => {
      try {
        return jsonResult(await searchCompanyJobs(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "search_contacts",
    {
      description:
        "Look up professional contacts for one persisted company. Returns saved contacts, fictional catalog matches, or people listed in JSON-LD on the company's public pages. Missing emails stay null. If none are known, research is incomplete and a careers or website URL is returned when available.",
      inputSchema: searchContactsQuerySchema,
    },
    async (query) => {
      try {
        return jsonResult(await searchContactsLive(query));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "save_contact",
    {
      description:
        "Save one professional contact with provenance. Personal emails are rejected. A repeated company and profile URL returns already_saved. Do not invent emails.",
      inputSchema: saveContactInputSchema,
    },
    async (input) => {
      try {
        return jsonResult(saveContact(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "get_outreach_context",
    {
      description:
        "Retrieve company, optional job, contact, and candidate evidence needed to draft outreach. speculative is true when no job is attached.",
      inputSchema: outreachContextInputSchema,
    },
    async (input) => {
      try {
        return jsonResult(getOutreachContext(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "save_outreach_draft",
    {
      description:
        "Save an outreach draft for human review. Drafts stay pending_review. This tool does not send messages. Repeated drafts for the same company, job, contact, and channel return already_saved.",
      inputSchema: saveOutreachDraftInputSchema,
    },
    async (input) => {
      try {
        return jsonResult(saveOutreachDraft(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "list_review_queue",
    {
      description:
        "Return a bounded company-first review queue with jobs, contacts, drafts, and recorded activity.",
      inputSchema: z.strictObject({
        limit: z.number().int().positive().max(20).optional(),
      }),
    },
    async ({ limit }) => {
      try {
        return jsonResult(listReviewQueue(undefined, limit ?? 20));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "save_job",
    {
      description:
        "Save one recommendation. Pass a listing from search_jobs, why it fits, and the gaps or unknowns. Optional companyId links the listing to a persisted company. Returns the record id and saved or already_saved. Saving the same listing again keeps the first assessment.",
      inputSchema: saveJobInputSchema,
    },
    async (input) => {
      try {
        return jsonResult(saveJob(input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

console.error("Career Radar MCP server running on stdio");
serveStdio(createServer);
