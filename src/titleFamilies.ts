export type TitleFamily = {
  name: string;
  phrases: readonly string[];
};

export const titleFamilies: readonly TitleFamily[] = [
  {
    name: "Software Engineer",
    phrases: [
      "software engineer",
      "software developer",
      "backend engineer",
      "front-end engineer",
      "frontend engineer",
      "front end engineer",
      "full-stack engineer",
      "fullstack engineer",
      "full stack engineer",
    ],
  },
  {
    name: "Product Engineer",
    phrases: ["product engineer"],
  },
  {
    name: "Forward Deployed Engineer",
    phrases: ["forward deployed", "forward-deployed"],
  },
  {
    name: "Member of Technical Staff",
    phrases: ["member of technical staff"],
  },
  {
    name: "Developer Advocate",
    phrases: [
      "developer advocate",
      "technical evangelist",
      "developer evangelist",
      "devrel",
    ],
  },
];

export function matchTitleFamily(title: string): string | null {
  const normalized = title.toLowerCase();
  const family = titleFamilies.find((candidate) =>
    candidate.phrases.some((phrase) => normalized.includes(phrase)),
  );
  return family?.name ?? null;
}
