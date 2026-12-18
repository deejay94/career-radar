import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { CandidateProfileError, getCandidateProfile } from "./getCandidateProfile.js";
import { JobSearchError, searchJobs, searchQuerySchema } from "./searchJobs.js";
import { SaveJobError, saveJob, saveJobInputSchema } from "./saveJob.js";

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
    error instanceof SaveJobError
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
    "search_jobs",
    {
      description:
        "Search Jobicy and Remotive for roles posted in the last 48 hours that match the watched titles and say remote, Washington, DC, or the United States. Title words are optional and must all appear in the title. The limit caps how many listings return. Each listing has a stable key.",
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
    "save_job",
    {
      description:
        "Save one recommendation. Pass a listing from search_jobs, why it fits, and the gaps or unknowns. Returns the record id and saved or already_saved. Saving the same listing again keeps the first assessment.",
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
