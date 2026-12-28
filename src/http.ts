import { assertPublicHttpUrl, parseHttpUrl, UnsafeUrlError } from "./safeUrl.js";

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 3_000_000;
export const DEFAULT_MAX_REDIRECTS = 5;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type HttpSuccess = {
  url: string;
  status: number;
  body: string;
  contentType: string;
};

export class HttpError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export type SafeFetchOptions = {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  resolveDns?: boolean;
  headers?: Record<string, string>;
};

export async function safeFetch(url: string, options: SafeFetchOptions = {}): Promise<HttpSuccess> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const resolveDns = options.resolveDns ?? true;

  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = resolveDns ? await assertPublicHttpUrl(current) : parseHttpUrl(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(parsed.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          accept: "text/html,application/json;q=0.9,*/*;q=0.8",
          "user-agent": "CareerRadar/0.1 (local personal job discovery)",
          ...options.headers,
        },
      });
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        throw error;
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new HttpError("Request timed out.");
      }
      throw new HttpError("Request failed.");
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new HttpError(`Redirect from ${parsed.toString()} did not include a location.`, response.status);
      }
      current = new URL(location, parsed).toString();
      continue;
    }

    if (!response.ok) {
      throw new HttpError(`Request failed with status ${response.status}.`, response.status);
    }

    const body = await readLimitedBody(response, maxBytes);
    return {
      url: parsed.toString(),
      status: response.status,
      body,
      contentType: response.headers.get("content-type") ?? "",
    };
  }

  throw new HttpError("Request exceeded the redirect limit.");
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared && Number(declared) > maxBytes) {
    throw new HttpError("Response exceeded the size limit.");
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError("Response exceeded the size limit.");
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}
