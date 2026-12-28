const NON_SOFTWARE_TITLE =
  /\b(mechanical|industrial|manufacturing|civil|chemical|aerospace|biomedical|electrical design|hardware design|process engineer|quality engineer|nuclear|optical engineer|materials engineer)\b/;
const NON_ENGINEERING_TITLE =
  /\b(account executive|sales|recruiter|marketing|copywriter|customer success manager|legal operations|people engineer|office manager)\b/;
const SOFTWARE_TITLE =
  /\b(software|developer|full[- ]stack|frontend|front[- ]end|backend|back[- ]end|product engineer|forward deployed|founding engineer|machine learning|ml engineer|ai engineer|applied ai|devops|sre|platform engineer|data engineer|data platform|typescript|python|react|node\.?js)\b/;

export function isRelevantEngineeringJob(
  job: {
    title: string;
    description?: string | null;
    roles?: Array<{ title?: string; slug?: string; parent_slug?: string | null }>;
  },
  titles: string[],
): boolean {
  const title = job.title.toLowerCase();
  if (NON_SOFTWARE_TITLE.test(title) && !SOFTWARE_TITLE.test(title)) {
    return false;
  }
  if (NON_ENGINEERING_TITLE.test(title) && !SOFTWARE_TITLE.test(title)) {
    return false;
  }
  if (titles.some((wanted) => title.includes(wanted.toLowerCase()))) {
    return true;
  }

  const haystack =
    `${job.title} ${job.description ?? ""} ${(job.roles ?? []).map((role) => `${role.title ?? ""} ${role.slug ?? ""} ${role.parent_slug ?? ""}`).join(" ")}`.toLowerCase();
  const engineeringTitle = SOFTWARE_TITLE.test(title) || /\b(engineer|developer|founding)\b/.test(title);
  const responsibility =
    /\b(forward deployed|customer[- ]facing|product engineer|applied ai|ai engineer|llm|machine learning|full[- ]stack|typescript|integrations?|deploy(?:ment|ing)?)\b/.test(
      haystack,
    );
  const engineeringRole = (job.roles ?? []).some((role) =>
    /\b(software|developer|engineering)\b/.test(`${role.title ?? ""} ${role.slug ?? ""} ${role.parent_slug ?? ""}`.toLowerCase()),
  );
  return (engineeringTitle || engineeringRole) && (responsibility || SOFTWARE_TITLE.test(title) || engineeringTitle);
}
