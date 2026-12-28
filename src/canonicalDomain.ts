export function canonicalDomain(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const withProtocol = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let hostname: string;
  try {
    hostname = new URL(withProtocol).hostname;
  } catch {
    return null;
  }

  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (normalized.length === 0) {
    return null;
  }

  return normalized.startsWith("www.") ? normalized.slice(4) : normalized;
}
