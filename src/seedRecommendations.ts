import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listRecommendations } from "./recommendations.js";
import { saveJob } from "./saveJob.js";

const seedPath = join(dirname(fileURLToPath(import.meta.url)), "..", "demo-recommendations.json");

export function seedRecommendations(): void {
  if (listRecommendations().length > 0) {
    return;
  }
  const rows = JSON.parse(readFileSync(seedPath, "utf8")) as Array<{
    source: string;
    key: string;
    company: string;
    title: string;
    location: string;
    postingUrl: string;
    reportedPay?: { summary: string; components: [] };
    fit: string;
    gaps: string;
  }>;
  for (const row of rows) {
    saveJob({
      listing: {
        source: row.source,
        key: row.key,
        company: row.company,
        title: row.title,
        location: row.location,
        postingUrl: row.postingUrl,
        reportedPay: row.reportedPay,
      },
      fit: row.fit,
      gaps: row.gaps,
    });
  }
}
