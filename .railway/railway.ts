import { defineRailway, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "career-radar";
export default defineRailway(() => {
  const careerRadar = service("career-radar", {
    build: { buildCommand: "pnpm install --frozen-lockfile --prod=false && pnpm build", buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "node dist/web.js",
    healthcheck: "/health",
    replicas: { "ams": 1 },
  });

  return project("career-radar", {
    variables: { managed: false },
    resources: [careerRadar],
  });
});
