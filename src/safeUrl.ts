import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain"]);

export function parseHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafeUrlError("URL is not valid.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError("URL must use HTTP or HTTPS.");
  }

  if (url.username || url.password) {
    throw new UnsafeUrlError("URL must not include credentials.");
  }

  const hostname = url.hostname.trim().toLowerCase().replace(/\.$/, "");
  if (hostname.length === 0) {
    throw new UnsafeUrlError("URL host is missing.");
  }

  if (BLOCKED_HOSTS.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new UnsafeUrlError("URL host is not a public destination.");
  }

  if (isPrivateAddress(hostname)) {
    throw new UnsafeUrlError("URL host is not a public destination.");
  }

  return url;
}

export async function assertPublicHttpUrl(value: string): Promise<URL> {
  const url = parseHttpUrl(value);
  const hostname = url.hostname;

  if (isIP(hostname)) {
    return url;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new UnsafeUrlError("URL host could not be resolved.");
  }

  if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new UnsafeUrlError("URL host is not a public destination.");
  }

  return url;
}

export function isPrivateAddress(value: string): boolean {
  const address = value.trim().toLowerCase();
  if (address === "127.0.0.1" || address === "::1" || address === "0.0.0.0" || address === "::") {
    return true;
  }

  if (address.startsWith("::ffff:")) {
    return isPrivateAddress(address.slice("::ffff:".length));
  }

  const ipv4 = address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octets = ipv4.slice(1).map((part) => Number(part));
    if (octets.some((part) => part > 255)) {
      return true;
    }
    const [a, b] = octets;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  return (
    address.startsWith("fc") ||
    address.startsWith("fd") ||
    address.startsWith("fe80:") ||
    address.startsWith("ff")
  );
}
