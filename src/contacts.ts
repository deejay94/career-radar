const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const GENERIC_LOCAL =
  /^(careers?|jobs?|hiring|talent|recruit(?:ing|ers?)?|hr|people|work|join|apply|hello|info|contact|team|office|admin|support|sales)$/i;
const FOUNDER_ROLE = /\b(?:co-?founders?|founders?|ceo)\b/i;
const FOUNDING_LEVEL_ONLY = /\bfounding[- ]level\b/i;

export type ClassifiedContacts = {
  hiringContact: string | null;
  founderContact: string | null;
};

export function extractEmails(text: string): string[] {
  return [...text.matchAll(EMAIL_PATTERN)].map((match) => match[0]!.toLowerCase());
}

export function isGenericHiringEmail(email: string): boolean {
  const local = email.split("@")[0] ?? "";
  return GENERIC_LOCAL.test(local);
}

export function classifyContacts(text: string, emails = extractEmails(text)): ClassifiedContacts {
  const unique = [...new Set(emails.map((email) => email.toLowerCase()))];
  const founderContact = unique.find((email) => isFounderContact(email, text)) ?? null;
  const hiringContact =
    unique.find((email) => email !== founderContact && isHiringContact(email, text)) ??
    unique.find((email) => email !== founderContact) ??
    founderContact;
  return { hiringContact, founderContact };
}

export function sanitizeStoredContacts(
  text: string,
  hiringContact: string | null,
  founderContact: string | null,
): ClassifiedContacts {
  const classified = classifyContacts(text, [
    ...extractEmails(text),
    ...(hiringContact ? [hiringContact] : []),
    ...(founderContact ? [founderContact] : []),
  ]);
  if (founderContact && isGenericHiringEmail(founderContact) && !isFounderContact(founderContact, text)) {
    return {
      hiringContact: classified.hiringContact ?? founderContact,
      founderContact: classified.founderContact,
    };
  }
  return {
    hiringContact: classified.hiringContact ?? hiringContact,
    founderContact: classified.founderContact,
  };
}

function isFounderContact(email: string, text: string): boolean {
  if (isGenericHiringEmail(email)) {
    return false;
  }
  if (!hasFounderIdentification(text)) {
    return false;
  }
  const local = email.split("@")[0] ?? "";
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const associated = new RegExp(
    `(?:co-?founder|founder|ceo)\\s*[:\\-]?\\s*${escaped}|${escaped}\\s*[:\\-]?\\s*(?:\\(|,)?\\s*(?:co-?founder|founder|ceo)\\b|(?:email|contact)\\s+(?:the\\s+)?(?:co-?founder|founder|ceo)[^\\n]{0,40}${escaped}`,
    "i",
  );
  if (associated.test(text) && !foundingLevelOnlyNear(text, email) && !candidateRequirementMention(text, email)) {
    return true;
  }
  const named = text.match(/\b(?:i(?:'m| am)\s+|founder[:\s]+|co-?founder[:\s]+)([A-Z][a-z]+)\b/i);
  if (named?.[1] && local === named[1].toLowerCase() && FOUNDER_ROLE.test(text)) {
    return true;
  }
  if (/^(founders?|ceo|cofounders?)$/i.test(local) && FOUNDER_ROLE.test(text)) {
    return true;
  }
  return false;
}

function hasFounderIdentification(text: string): boolean {
  const withoutFoundingLevel = text.replace(/\bfounding[- ]level\b/gi, " ");
  const withoutRequirements = withoutFoundingLevel.replace(
    /\b(?:experience|background)\b[^.]{0,80}\b(?:founder|founding)\b/gi,
    " ",
  );
  return FOUNDER_ROLE.test(withoutRequirements);
}

function candidateRequirementMention(text: string, email: string): boolean {
  const index = text.toLowerCase().indexOf(email.toLowerCase());
  const window = text.slice(Math.max(0, index - 160), index + email.length + 40);
  return /\b(?:experience|background|fit if)\b[^.]{0,120}\bfounder\b/i.test(window);
}

function foundingLevelOnlyNear(text: string, email: string): boolean {
  const index = text.toLowerCase().indexOf(email.toLowerCase());
  if (index < 0) {
    return false;
  }
  const window = text.slice(Math.max(0, index - 80), index + email.length + 80);
  return FOUNDING_LEVEL_ONLY.test(window) && !FOUNDER_ROLE.test(window.replace(/\bfounding[- ]level\b/gi, " "));
}

function isHiringContact(email: string, text: string): boolean {
  if (isGenericHiringEmail(email)) {
    return true;
  }
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:hiring|recruit|talent|apply|resume|cv)\\b[^\\n]{0,60}${escaped}|${escaped}[^\\n]{0,40}\\b(?:hiring|recruit)`, "i").test(
    text,
  );
}
