import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { canonicalDomain } from "./canonicalDomain.ts";
import { CandidateProfileError, getCandidateProfile } from "./getCandidateProfile.ts";

describe("getCandidateProfile", () => {
  it("reads the fictional profile into roles, preferences, and evidence", () => {
    const profile = getCandidateProfile();

    assert.equal(profile.targetRoles[0], "Software Engineer");
    assert.equal(profile.preferences.minimumBasePay, 150000);
    assert.equal(profile.preferences.industries?.[0], "AI");
    assert.equal(profile.evidence[1]?.technologies[0], "Python");
    assert.equal(profile.evidence[1]?.setting, "personal");
  });

  it("reports a missing file without reading personal data", () => {
    const directory = mkdtempSync(join(tmpdir(), "career-radar-profile-"));
    const profilePath = join(directory, "missing.json");

    try {
      assert.throws(
        () => getCandidateProfile(profilePath),
        (error: unknown) => {
          assert.ok(error instanceof CandidateProfileError);
          assert.equal(error.message, "Candidate profile file is missing (missing.json).");
          return true;
        },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a malformed profile without echoing file contents", () => {
    const directory = mkdtempSync(join(tmpdir(), "career-radar-profile-"));
    const secret = "secret-salary-word";
    const profilePath = join(directory, "bad.json");
    const profile = {
      targetRoles: ["Product Engineer"],
      preferences: {
        workplace: "remote",
        location: "United States",
        minimumBasePay: secret,
      },
      evidence: [
        {
          built: "A scheduling app",
          technologies: ["TypeScript"],
          setting: "professional",
          timeframe: "2021-2024",
        },
      ],
    };

    try {
      writeFileSync(profilePath, JSON.stringify(profile));
      assert.throws(
        () => getCandidateProfile(profilePath),
        (error: unknown) => {
          assert.ok(error instanceof CandidateProfileError);
          assert.match(error.message, /preferences\.minimumBasePay: expected number/);
          assert.equal(error.message.includes(secret), false);
          return true;
        },
      );

      writeFileSync(profilePath, `{ "note": "${secret}"`);
      assert.throws(
        () => getCandidateProfile(profilePath),
        (error: unknown) => {
          assert.ok(error instanceof CandidateProfileError);
          assert.equal(error.message, "Candidate profile file is not valid JSON (bad.json).");
          assert.equal(error.message.includes(secret), false);
          return true;
        },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("canonicalDomain", () => {
  it("normalizes a company website to a lowercase host without www", () => {
    assert.equal(canonicalDomain("https://www.Example.com/careers"), "example.com");
    assert.equal(canonicalDomain("example.com"), "example.com");
    assert.equal(canonicalDomain(""), null);
  });
});
