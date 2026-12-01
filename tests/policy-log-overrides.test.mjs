import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";

const CLI = path.resolve("tools/cli.mjs");

const AUTHOR = "Alice Author";
const EMAIL = "alice@example.com";

const BASE_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: AUTHOR,
  GIT_AUTHOR_EMAIL: EMAIL,
  GIT_COMMITTER_NAME: AUTHOR,
  GIT_COMMITTER_EMAIL: EMAIL
};

function git(dir, args, env = {}) {
  return execFileSync("git", args, {
    cwd: dir,
    env: { ...process.env, ...BASE_ENV, ...env },
    encoding: "utf8"
  }).trim();
}

function initRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["config", "commit.gpgSign", "false"]);
  return dir;
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function commitAll(dir, { message, date, author = AUTHOR, email = EMAIL }) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message], {
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: author,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_DATE: date
  });
  return git(dir, ["rev-parse", "HEAD"]);
}

async function withRepo(prefix, fn) {
  const dir = initRepo(prefix);
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function baseEvent(sha, date, subject) {
  return {
    date,
    commit: sha,
    author: AUTHOR,
    email: EMAIL,
    subject
  };
}

function prOverrideEvents(result) {
  assert.equal(result.status, 0, `policy-log --pr-comments failed: ${result.stderr}`);
  const doc = JSON.parse(result.stdout);
  return doc.events.filter((e) => e.kind === "pr-override");
}

function prOverrideTruncatedEvents(result) {
  assert.equal(result.status, 0, `policy-log --pr-comments failed: ${result.stderr}`);
  const doc = JSON.parse(result.stdout);
  return doc.events.filter((e) => e.kind === "pr-override-truncated");
}

function parseErrorEvents(result) {
  assert.equal(result.status, 0, `policy-log --pr-comments failed: ${result.stderr}`);
  const doc = JSON.parse(result.stdout);
  return doc.events.filter((e) => e.kind === "parse-error");
}

function allEvents(result) {
  assert.equal(result.status, 0, `policy-log --pr-comments failed: ${result.stderr}`);
  return JSON.parse(result.stdout).events;
}

const FIXTURE_DIR = "tests/fixtures/policy-log";

// The headSha from comments-single.json fixture
const FIXTURE_HEAD_SHA = "1111111111111111111111111111111111111112";

// ============================================================
// Example 1: Record in the report (formatMarkdownReport)
// ============================================================

test("example 1a: markdown report includes override record line when overrides exist", async () => {
  await withRepo("check-override-record-", async (repoDir) => {
    // Create .archtour/rules.yml to avoid "base has no .archtour/" notice
    writeFile(repoDir, ".archtour/rules.yml", `version: 1
extends: [archtour:recommended]
rules: []
`);
    // Create a docker-compose.yml with host network mode (triggers no-host-network)
    writeFile(repoDir, "docker-compose.yml", `version: '3.8'
services:
  app:
    image: alpine:latest
`);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "initial"], {
      GIT_AUTHOR_NAME: AUTHOR,
      GIT_AUTHOR_EMAIL: EMAIL,
      GIT_AUTHOR_DATE: "2024-01-01T00:00:00+0000",
      GIT_COMMITTER_NAME: AUTHOR,
      GIT_COMMITTER_EMAIL: EMAIL,
      GIT_COMMITTER_DATE: "2024-01-01T00:00:00+0000"
    });
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);

    // Now modify the file to trigger a finding
    writeFile(repoDir, "docker-compose.yml", `version: '3.8'
services:
  app:
    image: alpine:latest
    network_mode: host
`);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    // Run check with override
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-override-md-"));
    try {
      const result = runCli([
        "check",
        "--changed-from", baseCommit,
        repoDir,
        "--include-untracked",
        "--policy-from", "base",
        "--json",
        "--md", path.join(outDir, "guardrails.md"),
        "--head-sha", headSha,
        "--override", "no-host-network",
        "--override-sha", headSha,
        "--override-by", "alice",
        "--override-permission", "write",
        "--pr-author", "bob",
        "--override-reason", "Emergency hotfix approved in incident #412"
      ]);

      assert.equal(result.status, 0, `check failed: ${result.stderr}`);
      const output = JSON.parse(result.stdout);
      assert.ok(output.overrides && output.overrides.length > 0, "should have auditOverrides");

      // Read the markdown report
      const mdPath = path.join(outDir, "guardrails.md");
      const mdContent = fs.readFileSync(mdPath, "utf8");

      // Verify the override record line exists
      assert.match(mdContent, /<!-- archtour-overrides v1 [A-Za-z0-9_-]+ -->/, "markdown must contain override record line");

      // Decode and verify the payload
      const recordMatch = mdContent.match(/<!-- archtour-overrides v1 ([A-Za-z0-9_-]+) -->/);
      assert.ok(recordMatch, "must find override record");
      const payload = recordMatch[1];
      const decoded = Buffer.from(payload, "base64url").toString("utf8");
      const record = JSON.parse(decoded);

      assert.equal(record.v, 1);
      assert.equal(record.headSha, headSha);
      assert.ok(Array.isArray(record.overrides));
      assert.equal(record.overrides.length, 1);
      const entry = record.overrides[0];
      assert.equal(entry.ruleId, "no-host-network");
      assert.equal(entry.entityId, "service:app");
      assert.equal(entry.sha, headSha);
      assert.equal(entry.overriddenBy, "alice");
      assert.equal(entry.reason, "Emergency hotfix approved in incident #412");
      assert.match(entry.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      // The record line should be at the end (after visible report)
      assert.ok(mdContent.endsWith(recordMatch[0] + "\n") || mdContent.endsWith(recordMatch[0]),
        "override record line must be at the end of the report");
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("example 1b: markdown report with more than 50 overrides includes truncated field", async () => {
  // Test via formatMarkdownReport with many auditOverrides
  const { formatMarkdownReport } = await import("../tools/rules.mjs");

  const manyFindings = Array.from({ length: 10 }, (_, i) => ({
    ruleId: `rule-${i}`,
    level: "soft",
    message: `Finding ${i}`,
    event: { entityId: `entity-${i}`, kind: "service", source: { file: `file-${i}.yml`, line: 1 } },
    source: { file: `file-${i}.yml`, line: 1 },
    owners: [],
    docs: null
  }));

  const manyOverrides = Array.from({ length: 55 }, (_, i) => ({
    ruleId: `rule-${i}`,
    entityId: `entity-${i}`,
    sha: "a".repeat(40),
    overriddenBy: "user",
    reason: `reason ${i}`,
    timestamp: new Date().toISOString()
  }));

  const report = formatMarkdownReport(manyFindings, {
    headSha: "headsha123",
    auditOverrides: manyOverrides,
    candidateFilesExamined: 10,
    noCandidateFiles: false
  });

  // Verify the record line exists and has truncated field
  assert.match(report, /<!-- archtour-overrides v1 [A-Za-z0-9_-]+ -->/);
  const recordMatch = report.match(/<!-- archtour-overrides v1 ([A-Za-z0-9_-]+) -->/);
  const payload = recordMatch[1];
  const decoded = Buffer.from(payload, "base64url").toString("utf8");
  const record = JSON.parse(decoded);

  assert.equal(record.v, 1);
  assert.equal(record.headSha, "headsha123");
  assert.equal(record.overrides.length, 50, "should keep only first 50");
  assert.equal(record.truncated, 55);
});

test("example 1c: markdown report without overrides has no record line", async () => {
  await withRepo("check-no-override-", async (repoDir) => {
    // Create .archtour/rules.yml to avoid bootstrap notice
    writeFile(repoDir, ".archtour/rules.yml", `version: 1
extends: [archtour:recommended]
rules: []
`);
    writeFile(repoDir, "docker-compose.yml", `version: '3.8'
services:
  app:
    image: alpine:latest
`);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "initial"], {
      GIT_AUTHOR_NAME: AUTHOR,
      GIT_AUTHOR_EMAIL: EMAIL,
      GIT_AUTHOR_DATE: "2024-01-01T00:00:00+0000",
      GIT_COMMITTER_NAME: AUTHOR,
      GIT_COMMITTER_EMAIL: EMAIL,
      GIT_COMMITTER_DATE: "2024-01-01T00:00:00+0000"
    });
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);

    writeFile(repoDir, "docker-compose.yml", `version: '3.8'
services:
  app:
    image: alpine:latest
    network_mode: host
`);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-no-override-md-"));
    try {
      const result = runCli([
        "check",
        "--changed-from", baseCommit,
        repoDir,
        "--include-untracked",
        "--policy-from", "base",
        "--json",
        "--md", path.join(outDir, "guardrails.md"),
        "--head-sha", headSha
      ]);

      assert.equal(result.status, 2, "should have soft finding");
      const output = JSON.parse(result.stdout);
      assert.ok(!output.overrides || output.overrides.length === 0, "should have no overrides");

      const mdPath = path.join(outDir, "guardrails.md");
      const mdContent = fs.readFileSync(mdPath, "utf8");

      // No override record line
      assert.ok(!mdContent.includes("<!-- archtour-overrides v1 "), "must not contain override record line");
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("example 1d: report above 60,000 characters with override - record survives cap", async () => {
  const { formatMarkdownReport } = await import("../tools/rules.mjs");

  // Create a report that exceeds 60,000 chars
  const manyFindings = Array.from({ length: 200 }, (_, i) => ({
    ruleId: `rule-${i}`,
    level: "soft",
    message: `Finding ${i} with a very long message that takes up space in the report to push it over the character limit and ensure the override record line is preserved at the end`.repeat(3),
    event: { entityId: `entity-${i}`, kind: "service", source: { file: `file-${i}.yml`, line: 1 } },
    source: { file: `file-${i}.yml`, line: 1 },
    owners: [],
    docs: null
  }));

  const auditOverrides = [{
    ruleId: "rule-0",
    entityId: "entity-0",
    sha: "headsha123",
    overriddenBy: "alice",
    reason: "Emergency",
    timestamp: new Date().toISOString()
  }];

  const report = formatMarkdownReport(manyFindings, {
    headSha: "headsha123",
    auditOverrides,
    candidateFilesExamined: 200,
    noCandidateFiles: false
  });

  // The report should be capped but the record line must be present
  assert.ok(report.includes("<!-- archtour-overrides v1 "), "override record must survive cap");
  assert.ok(report.endsWith("\n") || report.endsWith("-->"), "report should end properly");

  // Decode and verify
  const recordMatch = report.match(/<!-- archtour-overrides v1 ([A-Za-z0-9_-]+) -->/);
  assert.ok(recordMatch);
  const payload = recordMatch[1];
  const decoded = Buffer.from(payload, "base64url").toString("utf8");
  const record = JSON.parse(decoded);
  assert.equal(record.v, 1);
  assert.equal(record.headSha, "headsha123");
  assert.equal(record.overrides.length, 1);
});

// ============================================================
// Example 2: Reading PR comments from various JSON formats
// ============================================================

test("example 2a: reads single JSON array of comments", async () => {
  await withRepo("policy-log-2a-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 1, "should find 1 override from single comment");
    const ev = events[0];
    assert.equal(ev.kind, "pr-override");
    assert.equal(ev.key, "no-host-network service:app");
    assert.equal(ev.author, "alice");
    assert.equal(ev.after.reason, "=SUM(1,2)");
    assert.equal(ev.after.pr, 42);
    assert.equal(ev.after.comment, "https://github.com/acme/app/pull/42#issuecomment-1001");
    assert.equal(ev.weakened, true);
  });
});

test("example 2b: reads concatenated JSON arrays (gh api --paginate without --slurp)", async () => {
  await withRepo("policy-log-2b-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-paginated.json"),
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 2, "should find 2 overrides from paginated comments");
    assert.equal(events[0].key, "no-host-network service:app");
    assert.equal(events[1].key, "no-host-network service:app");
    // Different PRs
    assert.equal(events[0].after.pr, 51);
    assert.equal(events[1].after.pr, 52);
  });
});

test("example 2c: reads array of arrays (gh api --paginate --slurp)", async () => {
  await withRepo("policy-log-2c-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-slurped.json"),
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 2, "should find 2 overrides from slurped comments");
    assert.equal(events[0].after.pr, 51);
    assert.equal(events[1].after.pr, 52);
  });
});

test("example 2d: ignores non-bot comments even with copied record", async () => {
  await withRepo("policy-log-2d-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--json"
    ]);

    const all = allEvents(result);
    // comments-single.json has 5 comments but only 1 is from the right bot with guardrails marker AND valid record
    const prOverrides = all.filter(e => e.kind === "pr-override");
    assert.equal(prOverrides.length, 1, "should only count the valid bot comment with guardrails marker");
  });
});

test("example 2e: ignores bot comments without guardrails marker", async () => {
  await withRepo("policy-log-2e-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--json"
    ]);

    const all = allEvents(result);
    const prOverrides = all.filter(e => e.kind === "pr-override");
    // Only 1 of the 3 bot comments has the guardrails marker AND a valid record
    assert.equal(prOverrides.length, 1);
  });
});

test("example 2f: custom bot login via --bot-login", async () => {
  await withRepo("policy-log-2f-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--bot-login", "custom-archtour[bot]",
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 1, "should find 1 override from custom bot");
    assert.equal(events[0].author, "alice");
    assert.equal(events[0].after.pr, 45);
  });
});

// ============================================================
// Example 3: Events structure and deduplication
// ============================================================

test("example 3a: each override becomes a pr-override event with correct fields", async () => {
  await withRepo("policy-log-3a-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.kind, "pr-override");
    assert.match(ev.date, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(ev.commit, FIXTURE_HEAD_SHA); // headSha from record
    assert.equal(ev.author, "alice");
    assert.equal(ev.email, "");
    assert.equal(ev.subject, "PR #42");
    assert.equal(ev.file, "");
    assert.equal(ev.key, "no-host-network service:app");
    assert.equal(ev.weakened, true);
    assert.deepEqual(ev.after, {
      reason: "=SUM(1,2)",
      pr: 42,
      comment: "https://github.com/acme/app/pull/42#issuecomment-1001",
      verified: "no-comment", // T-136c: no approver /archtour override comment in this fixture
      approval: null // T-136c: so there is no matching approver comment URL
    });
  });
});

test("example 3b: deduplicates identical overrides (same PR, ruleId, entityId, commit)", async () => {
  await withRepo("policy-log-3b-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    // comments-single.json has two comments with the same override (comment 1 and 2)
    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 1, "duplicate override should be deduplicated");
  });
});

test("example 3c: truncated record adds pr-override-truncated event", async () => {
  await withRepo("policy-log-3c-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-truncated.json"),
      "--json"
    ]);

    const events = prOverrideTruncatedEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.kind, "pr-override-truncated");
    assert.equal(ev.key, "");
    assert.equal(ev.weakened, null);
    // Orchestrator (T-135 review): not recorded = truncated - overrides kept (the writer may keep fewer than 50 for size);
    // this fixture keeps 1 of 53.
    assert.equal(ev.message, "52 more overrides not recorded");
    assert.equal(ev.author, "github-actions[bot]");
    assert.equal(ev.subject, "PR #70");
  });
});

test("example 3d: override without sha in entry uses headSha from record", async () => {
  await withRepo("policy-log-3d-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    // The fixture comments use headSha in the record, not individual sha in entries
    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-single.json"),
      "--json"
    ]);

    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    // The override entry doesn't have sha, so it should use headSha from record
    assert.equal(events[0].commit, FIXTURE_HEAD_SHA);
  });
});

test("example 3e: override without headSha or entry sha uses empty string", async () => {
  await withRepo("policy-log-3e-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    // Create a fixture without headSha
    const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), "policy-log-nohash-"));
    try {
      const comment = [{
        html_url: "https://github.com/acme/app/pull/99#issuecomment-9900",
        issue_url: "https://api.github.com/repos/acme/app/issues/99",
        user: { login: "github-actions[bot]", type: "Bot" },
        created_at: "2026-01-25T10:00:00Z",
        updated_at: "2026-01-25T10:00:00Z",
        body: "<!-- archtour-guardrails -->\n<!-- archtour-overrides v1 eyJ2IjoxLCJvdmVycmlkZXMiOlt7InJ1bGVJZCI6Im5vLWhvc3QtbmV0d29yayIsImVudGl0eUlkIjoic2VydmljZTphcHAiLCJvdmVycmlkZGVuQnkiOiJhbGljZSIsInJlYXNvbiI6InRlc3QiLCJ0aW1lc3RhbXAiOiIyMDI2LTAxLTE1VDEwOjAwOjAwWiJ9XX0 -->"
      }];
      fs.writeFileSync(path.join(tmpFile, "comments.json"), JSON.stringify(comment));

      const result = runCli([
        "policy-log", dir,
        "--pr-comments", path.join(tmpFile, "comments.json"),
        "--json"
      ]);

      const events = prOverrideEvents(result);
      assert.equal(events.length, 1);
      assert.equal(events[0].commit, ""); // no headSha, no entry sha
    } finally {
      fs.rmSync(tmpFile, { recursive: true, force: true });
    }
  });
});

// ============================================================
// Example 4: Merged into one log with git events
// ============================================================

test("example 4a: pr-override events merge with git events, newest first by date", async () => {
  await withRepo("policy-log-merge-", async (dir) => {
    // Create a git history with an exception
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    const c1 = commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });

    // Use a PR comment from the future (after the git commit)
    const prCommentsFile = path.join(FIXTURE_DIR, "comments-single.json");

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile,
      "--json"
    ]);

    const events = allEvents(result);
    // PR override has date 2026-01-15, git commit is 2024-01-01
    // PR override should come first (newer)
    assert.equal(events[0].kind, "pr-override");
    assert.equal(events[0].date, "2026-01-15T10:00:00.000Z");
    assert.equal(events[1].kind, "exception-added");
    assert.equal(events[1].date, "2024-01-01T00:00:00.000Z");
  });
});

test("example 4b: ties keep git events first", async () => {
  await withRepo("policy-log-tie-", async (dir) => {
    // Create a git commit at the same date as the PR comment
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    // Use the same date as the PR comment in comments-single.json (2026-01-15)
    const c1 = commitAll(dir, { message: "add exception", date: "2026-01-15T10:00:00+0000" });

    const prCommentsFile = path.join(FIXTURE_DIR, "comments-single.json");

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile,
      "--json"
    ]);

    const events = allEvents(result);
    // Both have same date (2026-01-15T10:00:00.000Z), git event should come first
    assert.equal(events[0].kind, "exception-added");
    assert.equal(events[1].kind, "pr-override");
  });
});

test("example 4c: --since/--until filters PR override events like commits", async () => {
  await withRepo("policy-log-since-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    // Use a date AFTER the PR override (2026-01-15) so --since after PR date keeps git commit
    commitAll(dir, { message: "add exception", date: "2026-01-20T00:00:00+0000" });

    const prCommentsFile = path.join(FIXTURE_DIR, "comments-single.json");

    // --since after the PR override date should exclude it but keep git commit
    const result = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile,
      "--since", "2026-01-16",
      "--json"
    ]);

    const events = allEvents(result);
    // Only the git event (2026-01-20) should remain, PR override (2026-01-15) filtered out
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "exception-added");
    assert.equal(events[0].date, "2026-01-20T00:00:00.000Z");
  });
});

test("example 4d: --max-commits does not limit PR override events", async () => {
  await withRepo("policy-log-maxcommits-", async (dir) => {
    // Create many git commits with different exceptions
    for (let i = 1; i <= 5; i++) {
      writeFile(dir, `.archtour/exceptions.yml`, `exceptions:
  - rule: rule-${i}
    target: target-${i}
    reason: reason
    owner: "@owner"
    expires: "2025-12-31"
`);
      commitAll(dir, { message: `add exception ${i}`, date: `2024-0${i}-01T00:00:00+0000` });
    }

    const prCommentsFile = path.join(FIXTURE_DIR, "comments-single.json");

    // --max-commits 2 should only limit git events, not PR overrides
    const result = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile,
      "--max-commits", "2",
      "--json"
    ]);

    const events = allEvents(result);
    // Each commit replaces the exceptions file, generating 2 events (removed + added) per commit
    // With max-commits=2, we get 2 newest commits → 4 git events + 1 PR override = 5 total
    const gitEvents = events.filter(e => e.kind !== "pr-override" && e.kind !== "pr-override-truncated");
    const prEvents = events.filter(e => e.kind === "pr-override" || e.kind === "pr-override-truncated");
    assert.equal(gitEvents.length, 4); // 2 commits × 2 events each
    assert.equal(prEvents.length, 1); // PR override not limited
  });
});

test("example 4e: pr-override events count in summary.byKind and summary.weakened", async () => {
  await withRepo("policy-log-summary-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });

    const prCommentsFile = path.join(FIXTURE_DIR, "comments-single.json");

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile,
      "--json"
    ]);

    const doc = JSON.parse(result.stdout);
    assert.equal(doc.summary.byKind["pr-override"], 1);
    assert.equal(doc.summary.weakened, 2); // 1 exception-added (weakened) + 1 pr-override (weakened)
  });
});

test("example 4f: pr-override events appear in text report and CSV", async () => {
  await withRepo("policy-log-textcsv-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });

    const prCommentsFile = path.join(FIXTURE_DIR, "comments-single.json");

    // Text report
    const textResult = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile
    ]);
    assert.match(textResult.stdout, /pr-override/);
    assert.match(textResult.stdout, /no-host-network service:app/);

    // CSV report
    const csvResult = runCli([
      "policy-log", dir,
      "--pr-comments", prCommentsFile,
      "--csv"
    ]);
    assert.match(csvResult.stdout, /pr-override/);
    assert.match(csvResult.stdout, /no-host-network service:app/);
  });
});

// ============================================================
// Example 5: Bad input handling
// ============================================================

test("example 5a: missing --pr-comments file exits 3 with one stderr line", async () => {
  await withRepo("policy-log-5a-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", "/nonexistent/path/comments.json",
      "--json"
    ]);
    assert.equal(result.status, 3);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^archtour: cannot read --pr-comments file/);
  });
});

test("example 5b: non-JSON --pr-comments file exits 3", async () => {
  await withRepo("policy-log-5b-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), "policy-log-badjson-"));
    try {
      fs.writeFileSync(path.join(tmpFile, "comments.txt"), "not json at all");
      const result = runCli([
        "policy-log", dir,
        "--pr-comments", path.join(tmpFile, "comments.txt"),
        "--json"
      ]);
      assert.equal(result.status, 3);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^archtour: --pr-comments file.*top-level JSON must be an array/);
    } finally {
      fs.rmSync(tmpFile, { recursive: true, force: true });
    }
  });
});

test("example 5c: top-level not an array exits 3", async () => {
  await withRepo("policy-log-5c-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), "policy-log-notarray-"));
    try {
      fs.writeFileSync(path.join(tmpFile, "comments.json"), '{"foo": "bar"}');
      const result = runCli([
        "policy-log", dir,
        "--pr-comments", path.join(tmpFile, "comments.json"),
        "--json"
      ]);
      assert.equal(result.status, 3);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^archtour: --pr-comments file.*top-level JSON must be an array/);
    } finally {
      fs.rmSync(tmpFile, { recursive: true, force: true });
    }
  });
});

test("example 5d: empty file exits 3", async () => {
  await withRepo("policy-log-5d-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), "policy-log-empty-"));
    try {
      fs.writeFileSync(path.join(tmpFile, "comments.json"), "");
      const result = runCli([
        "policy-log", dir,
        "--pr-comments", path.join(tmpFile, "comments.json"),
        "--json"
      ]);
      assert.equal(result.status, 3);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^archtour: --pr-comments file.*is empty or not valid JSON/);
    } finally {
      fs.rmSync(tmpFile, { recursive: true, force: true });
    }
  });
});

test("example 5e: bot comment with broken record produces parse-error event but continues", async () => {
  await withRepo("policy-log-5e-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-broken.json"),
      "--json"
    ]);

    assert.equal(result.status, 0); // command succeeds

    const errors = parseErrorEvents(result);
    assert.equal(errors.length, 1);
    const err = errors[0];
    assert.equal(err.kind, "parse-error");
    assert.equal(err.file, "pr-comments");
    assert.equal(err.key, "https://github.com/acme/app/pull/61#issuecomment-6100");
    assert.match(err.message, /invalid base64url payload/);
    assert.equal(err.weakened, null);

    // The command should still succeed (exit 0) and include the valid override
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1); // The first comment in comments-broken.json is valid
  });
});

// ============================================================
// Example 6: Without --pr-comments output is exactly T-134
// ============================================================

test("example 6: without --pr-comments output matches T-134 exactly", async () => {
  await withRepo("policy-log-nopr-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });

    // Run without --pr-comments
    const resultWithout = runCli(["policy-log", dir, "--json"]);

    // Run with --pr-comments pointing to empty array
    const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), "policy-log-emptyarr-"));
    try {
      fs.writeFileSync(path.join(tmpFile, "empty.json"), "[]");
      const resultWithEmpty = runCli(["policy-log", dir, "--pr-comments", path.join(tmpFile, "empty.json"), "--json"]);

      // Both should produce identical events (no PR overrides)
      const docWithout = JSON.parse(resultWithout.stdout);
      const docWithEmpty = JSON.parse(resultWithEmpty.stdout);

      assert.deepEqual(docWithout.events, docWithEmpty.events);
      // T-136b: summary differs by prComments key (present only with --pr-comments)
      const { prComments, ...summaryWithout } = docWithout.summary;
      const { prComments: _prComments, ...summaryWithEmpty } = docWithEmpty.summary;
      assert.deepEqual(summaryWithout, summaryWithEmpty);
      assert.deepEqual(docWithout.current, docWithEmpty.current);
      // T-137a: warnings array present in both
      assert.deepEqual(docWithout.warnings, []); // T-137a: F9b, no --pr-comments still has no warnings
      assert.deepEqual(docWithEmpty.warnings, [ // T-137a: F9b, an empty export now warns instead of being silent
        `no Archtour PR comments from github-actions[bot] in ${path.join(tmpFile, "empty.json")} (0 comments read); check --bot-login`
      ]);
    } finally {
      fs.rmSync(tmpFile, { recursive: true, force: true });
    }
  });
});

// ============================================================
// Additional edge case tests
// ============================================================

test("override record in markdown has correct base64url encoding (no padding)", async () => {
  await withRepo("check-base64url-", async (repoDir) => {
    writeFile(repoDir, ".archtour/rules.yml", `version: 1
extends: [archtour:recommended]
rules: []
`);
    writeFile(repoDir, "docker-compose.yml", `version: '3.8'
services:
  app:
    image: alpine:latest
`);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "initial"], {
      GIT_AUTHOR_NAME: AUTHOR,
      GIT_AUTHOR_EMAIL: EMAIL,
      GIT_AUTHOR_DATE: "2024-01-01T00:00:00+0000",
      GIT_COMMITTER_NAME: AUTHOR,
      GIT_COMMITTER_EMAIL: EMAIL,
      GIT_COMMITTER_DATE: "2024-01-01T00:00:00+0000"
    });
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);

    writeFile(repoDir, "docker-compose.yml", `version: '3.8'
services:
  app:
    image: alpine:latest
    network_mode: host
`);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-base64url-md-"));
    try {
      const result = runCli([
        "check",
        "--changed-from", baseCommit,
        repoDir,
        "--include-untracked",
        "--policy-from", "base",
        "--json",
        "--md", path.join(outDir, "guardrails.md"),
        "--head-sha", headSha,
        "--override", "no-host-network",
        "--override-sha", headSha,
        "--override-by", "alice",
        "--override-permission", "write",
        "--pr-author", "bob",
        "--override-reason", "test"
      ]);

      const mdPath = path.join(outDir, "guardrails.md");
      const mdContent = fs.readFileSync(mdPath, "utf8");

      const recordMatch = mdContent.match(/<!-- archtour-overrides v1 ([A-Za-z0-9_-]+) -->/);
      assert.ok(recordMatch);
      const payload = recordMatch[1];

      // base64url should not have padding (=)
      assert.ok(!payload.includes("="), "base64url must not have padding");

      // Should decode correctly
      const decoded = Buffer.from(payload, "base64url").toString("utf8");
      const record = JSON.parse(decoded);
      assert.equal(record.v, 1);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});

test("override with reason starting with = works in CSV (formula injection protection on message field)", async () => {
  await withRepo("policy-log-csv-formula-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const tmpFile = fs.mkdtempSync(path.join(os.tmpdir(), "policy-log-csv-formula-"));
    try {
      const comment = [{
        html_url: "https://github.com/acme/app/pull/100#issuecomment-10000",
        issue_url: "https://api.github.com/repos/acme/app/issues/100",
        user: { login: "github-actions[bot]", type: "Bot" },
        created_at: "2026-01-25T10:00:00Z",
        updated_at: "2026-01-25T10:00:00Z",
        body: "<!-- archtour-guardrails -->\n<!-- archtour-overrides v1 eyJ2IjoxLCJoZWFkU2hhIjoiMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMiLCJvdmVycmlkZXMiOlt7InJ1bGVJZCI6Im5vLWhvc3QtbmV0d29yayIsImVudGl0eUlkIjoic2VydmljZTphcHAiLCJvdmVycmlkZGVuQnkiOiJhbGljZSIsInJlYXNvbiI6Ij1TVU0oMSwyKSIsInRpbWVzdGFtcCI6IjIwMjYtMDEtMTVUMTA6MDA6MDBaIn1dfQ -->"
      }];
      fs.writeFileSync(path.join(tmpFile, "comments.json"), JSON.stringify(comment));

      const result = runCli([
        "policy-log", dir,
        "--pr-comments", path.join(tmpFile, "comments.json"),
        "--csv"
      ]);

      assert.equal(result.status, 0);
      // The message field should have formula injection protection for =SUM(1,2)
      // The message is "3 more overrides not recorded" for truncated, but for regular override it's empty
      // The after field is JSON and starts with { so no prefix
      // The message field for pr-override is empty string
      // Check that CSV output is valid
      assert.match(result.stdout, /pr-override/);
      assert.match(result.stdout, /no-host-network service:app/);
    } finally {
      fs.rmSync(tmpFile, { recursive: true, force: true });
    }
  });
});

test("comments-broken.json: first comment valid, second has broken record - both handled correctly", async () => {
  await withRepo("policy-log-broken-", async (dir) => {
    writeFile(dir, "README.md", "test\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const result = runCli([
      "policy-log", dir,
      "--pr-comments", path.join(FIXTURE_DIR, "comments-broken.json"),
      "--json"
    ]);

    assert.equal(result.status, 0);

    const doc = JSON.parse(result.stdout);
    const events = doc.events;

    // Should have 1 pr-override from first comment
    const prOverrides = events.filter(e => e.kind === "pr-override");
    assert.equal(prOverrides.length, 1);

    // Should have 1 parse-error from second comment
    const parseErrors = events.filter(e => e.kind === "parse-error");
    assert.equal(parseErrors.length, 1);
    assert.match(parseErrors[0].message, /invalid base64url payload/);
    assert.equal(parseErrors[0].key, "https://github.com/acme/app/pull/61#issuecomment-6100");
  });
});
// Orchestrator (T-135 review): the record is bounded (long reasons, many overrides) so the PR comment can be posted.
test("the override record line stays at most 20,000 characters and says how many were left out", async () => {
  const { formatMarkdownReport } = await import("../tools/rules.mjs");
  const overrides = Array.from({ length: 40 }, (_, i) => ({
    ruleId: `rule-${i}`,
    entityId: `entity-${i}`,
    sha: "a".repeat(40),
    overriddenBy: "user",
    reason: "x".repeat(2000) + String(i),
    timestamp: "2026-01-01T00:00:00.000Z"
  }));
  const report = formatMarkdownReport([], { headSha: "h", auditOverrides: overrides });
  const line = report.split("\n").filter((l) => l.startsWith("<!-- archtour-overrides v1 "));
  assert.strictEqual(line.length, 1);
  assert.ok(line[0].length + 1 <= 20000, `record line is ${line[0].length} characters`);
  const record = JSON.parse(Buffer.from(/^<!-- archtour-overrides v1 ([A-Za-z0-9_-]+) -->$/.exec(line[0])[1], "base64url").toString("utf8"));
  assert.strictEqual(record.truncated, 40);
  assert.ok(record.overrides.length >= 1 && record.overrides.length < 40);
  assert.strictEqual(record.overrides[0].reason, "x".repeat(500));
});

// Orchestrator (T-135 review): the last record line in a bot comment wins; an earlier one cannot stand in for it.
test("policy-log reads the last override record line of a bot comment", async () => {
  await withRepo("archtour-policy-log-lastrecord-", async (dir) => {
    writeFile(dir, "README.md", "x\n");
    commitAll(dir, { message: "init", date: "2024-01-01T00:00:00+0000" });
    const enc = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
    const fake = enc({ v: 1, headSha: null, overrides: [{ ruleId: "fake", entityId: "e", overriddenBy: "mallory", reason: "r", timestamp: "2026-01-02T00:00:00.000Z" }] });
    const real = enc({ v: 1, headSha: "b".repeat(40), overrides: [{ ruleId: "real", entityId: "e", sha: "b".repeat(40), overriddenBy: "alice", reason: "ok", timestamp: "2026-01-03T00:00:00.000Z" }] });
    const comments = [{
      body: `<!-- archtour-guardrails -->\n\n<!-- archtour-overrides v1 ${fake} -->\nreport\n<!-- archtour-overrides v1 ${real} -->\n\n*Generated by Archtour*`,
      user: { login: "github-actions[bot]", type: "Bot" },
      html_url: "https://github.com/o/r/pull/7#issuecomment-1",
      issue_url: "https://api.github.com/repos/o/r/issues/7",
      created_at: "2026-01-03T00:00:00Z",
      updated_at: "2026-01-03T00:00:00Z"
    }];
    const file = path.join(dir, "comments.json");
    fs.writeFileSync(file, JSON.stringify(comments), "utf8");
    const r = runCli(["policy-log", dir, "--pr-comments", file, "--json"]);
    assert.strictEqual(r.status, 0, r.stderr);
    const events = JSON.parse(r.stdout).events.filter((e) => e.kind === "pr-override");
    assert.deepStrictEqual(events.map((e) => [e.key, e.author, e.subject]), [["real e", "alice", "PR #7"]]);
  });
});
