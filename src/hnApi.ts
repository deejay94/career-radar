import * as z from "zod";
import { HttpError, safeFetch, type SafeFetchOptions } from "./http.js";

export const HN_FIREBASE_BASE = "https://hacker-news.firebaseio.com/v0";
export const HN_ITEM_URL = "https://news.ycombinator.com/item?id=";
export const HN_PROVIDER = "hacker-news";
export const HN_SOURCE_NAME = "Hacker News";

const hnItemSchema = z
  .object({
    id: z.number(),
    by: z.string().optional(),
    title: z.string().optional(),
    text: z.string().optional(),
    type: z.string().optional(),
    parent: z.number().optional(),
    kids: z.array(z.number()).optional(),
    time: z.number().optional(),
    deleted: z.boolean().optional(),
    dead: z.boolean().optional(),
    submitted: z.array(z.number()).optional(),
  })
  .passthrough();

const hnUserSchema = z
  .object({
    id: z.string(),
    submitted: z.array(z.number()).optional(),
  })
  .passthrough();

export type HnItem = z.infer<typeof hnItemSchema>;
export type HnUser = z.infer<typeof hnUserSchema>;

export class HackerNewsError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "HackerNewsError";
    this.status = status;
  }
}

export async function fetchHnItem(id: number, options: SafeFetchOptions = {}): Promise<HnItem | null> {
  try {
    const response = await safeFetch(`${HN_FIREBASE_BASE}/item/${id}.json`, {
      ...options,
      headers: { accept: "application/json", ...options.headers },
    });
    if (!response.body || response.body === "null") {
      return null;
    }
    const parsed = hnItemSchema.safeParse(JSON.parse(response.body) as unknown);
    if (!parsed.success) {
      throw new HackerNewsError(`Hacker News item ${id} was malformed.`);
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof HackerNewsError) {
      throw error;
    }
    if (error instanceof HttpError) {
      throw new HackerNewsError(error.message, error.status);
    }
    throw new HackerNewsError("Hacker News item could not be fetched.");
  }
}

export async function fetchHnUser(id: string, options: SafeFetchOptions = {}): Promise<HnUser> {
  const response = await safeFetch(`${HN_FIREBASE_BASE}/user/${encodeURIComponent(id)}.json`, {
    ...options,
    headers: { accept: "application/json", ...options.headers },
  });
  const parsed = hnUserSchema.safeParse(JSON.parse(response.body) as unknown);
  if (!parsed.success || !parsed.data.submitted) {
    throw new HackerNewsError("Hacker News whoishiring user payload was malformed.");
  }
  return parsed.data;
}

export async function findLatestHnThreads(options: SafeFetchOptions & { scanLimit?: number } = {}): Promise<{
  hiring: HnItem | null;
  freelancer: HnItem | null;
  requests: number;
}> {
  const user = await fetchHnUser("whoishiring", options);
  let requests = 1;
  let hiring: HnItem | null = null;
  let freelancer: HnItem | null = null;
  const scanLimit = options.scanLimit ?? 60;

  for (const id of (user.submitted ?? []).slice(0, scanLimit)) {
    if (hiring && freelancer) {
      break;
    }
    const item = await fetchHnItem(id, options);
    requests += 1;
    if (!item?.title) {
      continue;
    }
    if (!hiring && /^Ask HN: Who is hiring\?/i.test(item.title)) {
      hiring = item;
    }
    if (!freelancer && /Freelancer\? Seeking freelancer\?/i.test(item.title)) {
      freelancer = item;
    }
  }

  return { hiring, freelancer, requests };
}

export async function fetchHnTopLevelComments(
  thread: HnItem,
  options: SafeFetchOptions & { concurrency?: number } = {},
): Promise<{ comments: HnItem[]; requests: number; skipped: number }> {
  const kids = thread.kids ?? [];
  const comments: HnItem[] = [];
  let skipped = 0;
  let requests = 0;
  const concurrency = options.concurrency ?? 6;

  for (let index = 0; index < kids.length; index += concurrency) {
    const batch = kids.slice(index, index + concurrency);
    const items = await Promise.all(batch.map((id) => fetchHnItem(id, options)));
    requests += batch.length;
    for (const item of items) {
      if (!item || item.deleted || item.dead || !item.text) {
        skipped += 1;
        continue;
      }
      comments.push(item);
    }
  }

  return { comments, requests, skipped };
}

export function hnCommentUrl(id: number): string {
  return `${HN_ITEM_URL}${id}`;
}
