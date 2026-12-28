import * as z from "zod";

export const HN_API = "https://hacker-news.firebaseio.com/v0";
const WHO_IS_HIRING_USER = `${HN_API}/user/whoishiring.json`;
const MAX_STORIES_TO_SCAN = 8;
const MAX_COMMENTS = 40;

const userSchema = z.object({
  submitted: z.array(z.number()).optional().default([]),
});

const itemSchema = z.object({
  id: z.number(),
  type: z.string().optional(),
  title: z.string().optional(),
  text: z.string().optional(),
  time: z.number().optional(),
  kids: z.array(z.number()).optional(),
  deleted: z.boolean().optional(),
  dead: z.boolean().optional(),
  url: z.string().optional(),
});

export type HnFetcher = (url: string) => Promise<Response>;

export type HnJobListing = {
  source: "hackernews";
  key: string;
  company: string;
  title: string;
  location?: string;
  postingUrl: string;
  postedAt: string;
  excerpt?: string;
};

export class HnSearchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "HnSearchError";
    this.status = status;
  }
}

function decodeHtml(value: string): string {
  return value
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replaceAll(/\s+/g, " ")
    .trim();
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

export function extractWebsiteFromComment(text: string): string | null {
  const plain = decodeHtml(text);
  const match = plain.match(/https?:\/\/[^\s)>\]]+/i);
  if (!match) {
    return null;
  }
  try {
    const url = new URL(match[0].replace(/[.,;]+$/, ""));
    if (url.hostname === "news.ycombinator.com" || url.hostname.endsWith(".ycombinator.com")) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function parseWhoIsHiringComment(text: string): {
  company: string;
  title: string;
  location?: string;
} | null {
  const plain = decodeHtml(text);
  if (plain.length === 0) {
    return null;
  }
  const firstLine = plain.split(/(?<=\S)\s{2,}|\n/)[0] ?? plain;
  const parts = firstLine.split("|").map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2 && !looksLikeUrl(parts[0] as string) && !looksLikeUrl(parts[1] as string)) {
    return {
      company: parts[0] as string,
      title: parts[1] as string,
      ...(parts[2] && !looksLikeUrl(parts[2]) ? { location: parts[2] } : {}),
    };
  }
  return null;
}

async function readJson(fetcher: HnFetcher, url: string): Promise<unknown> {
  const response = await fetcher(url);
  if (!response.ok) {
    throw new HnSearchError(`Hacker News request failed with status ${response.status}.`, response.status);
  }
  return response.json();
}

export async function fetchWhoIsHiringJobs(
  fetcher: HnFetcher = fetch,
  commentLimit = MAX_COMMENTS,
): Promise<HnJobListing[]> {
  const user = userSchema.safeParse(await readJson(fetcher, WHO_IS_HIRING_USER));
  if (!user.success) {
    throw new HnSearchError("Hacker News Who's Hiring user response was invalid.");
  }

  let threadId: number | null = null;
  for (const storyId of user.data.submitted.slice(0, MAX_STORIES_TO_SCAN)) {
    const item = itemSchema.safeParse(await readJson(fetcher, `${HN_API}/item/${storyId}.json`));
    if (!item.success) {
      continue;
    }
    const title = item.data.title ?? "";
    if (/who is hiring/i.test(title) && !/wants to be hired/i.test(title)) {
      threadId = item.data.id;
      const kids = (item.data.kids ?? []).slice(0, commentLimit);
      const listings: HnJobListing[] = [];
      for (const kid of kids) {
        const comment = itemSchema.safeParse(await readJson(fetcher, `${HN_API}/item/${kid}.json`));
        if (!comment.success || comment.data.deleted || comment.data.dead || !comment.data.text) {
          continue;
        }
        const parsed = parseWhoIsHiringComment(comment.data.text);
        if (!parsed) {
          continue;
        }
        const postedAt = comment.data.time
          ? new Date(comment.data.time * 1000).toISOString()
          : new Date().toISOString();
        listings.push({
          source: "hackernews",
          key: `hackernews:${comment.data.id}`,
          company: parsed.company,
          title: parsed.title,
          postingUrl: `https://news.ycombinator.com/item?id=${comment.data.id}`,
          postedAt,
          excerpt: decodeHtml(comment.data.text).slice(0, 500),
          ...(parsed.location ? { location: parsed.location } : {}),
        });
      }
      return listings;
    }
  }

  if (threadId === null) {
    throw new HnSearchError("Hacker News Who's Hiring thread was not found.");
  }
  return [];
}
