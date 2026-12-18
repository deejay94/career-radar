export type TitleFamily = {
  name: string;
  phrases: readonly string[];
};

export const titleFamilies: readonly TitleFamily[] = [
  {
    name: "Forward Deployed Engineer",
    phrases: [
      "forward deployed",
      "forward-deployed",
      "deployment strategist",
      "field software engineer",
      "field engineer",
      "resident engineer",
      "customer engineer",
      "implementation engineer",
    ],
  },
  {
    name: "Developer Advocate",
    phrases: [
      "developer advocate",
      "developer relations",
      "technical evangelist",
      "developer evangelist",
      "technology evangelist",
      "tech evangelist",
      "cloud advocate",
      "platform evangelist",
      "api evangelist",
      "devrel",
    ],
  },
  {
    name: "Product Engineer",
    phrases: ["product engineer"],
  },
  {
    name: "Member of Technical Staff",
    phrases: ["member of technical staff"],
  },
  {
    name: "Technical Sales Engineer",
    phrases: ["technical sales engineer"],
  },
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
];

export function matchTitleFamily(title: string): string | null {
  const normalized = title.toLowerCase();
  const family = titleFamilies.find((candidate) =>
    candidate.phrases.some((phrase) => normalized.includes(phrase)),
  );
  return family?.name ?? null;
}
