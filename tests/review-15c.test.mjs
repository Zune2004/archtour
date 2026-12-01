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

function prOverrideEvents(result) {
  assert.equal(result.status, 0, `policy-log --pr-comments failed: ${result.stderr}`);
  const doc = JSON.parse(result.stdout);
  return doc.events.filter((e) => e.kind === "pr-override");
}

function makeOverrideRecord(overrides, headSha = null, truncated = undefined) {
  const payload = { v: 1, overrides };
  if (headSha) payload.headSha = headSha;
  if (truncated !== undefined) payload.truncated = truncated;
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function makeComment(opts = {}) {
  const {
    login = "github-actions[bot]",
    type = "Bot",
    html_url = "https://github.com/acme/app/pull/42#issuecomment-1001",
    issue_url = "https://api.github.com/repos/acme/app/issues/42",
    created_at = "2026-01-15T10:00:00Z",
    updated_at = "2026-01-15T10:00:00Z",
    body = "",
    record
  } = opts;

  let commentBody = body;
  if (record) commentBody = `<!-- archtour-guardrails -->\n<!-- archtour-overrides v1 ${record} -->`;

  return {
    html_url,
    issue_url,
    user: { login, type },
    created_at,
    updated_at,
    body: commentBody
  };
}

// The approver's own comment is the plain-text `/archtour override <rule> <sha> <reason>` line that
// `parseOverrideComment` reads; the bot's base64 record is a separate comment.
function overrideBody(ruleId, sha, reason = "Emergency hotfix") {
  return `/archtour override ${ruleId} ${sha} ${reason}`;
}

function writeCommentsFile(dir, comments, filename = "comments.json") {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, JSON.stringify(comments), "utf8");
  return filePath;
}

function botRecord(opts, record, headSha) {
  const entry = {
    ruleId: opts.ruleId,
    entityId: opts.entityId || "service:app",
    sha: headSha,
    overriddenBy: opts.overriddenBy || "alice",
    reason: opts.reason || "Emergency hotfix",
    timestamp: opts.timestamp || "2026-01-15T10:00:00.000Z"
  };
  return makeComment({
    login: "github-actions[bot]",
    type: "Bot",
    html_url: opts.html_url || "https://github.com/acme/app/pull/42#issuecomment-1000",
    issue_url: opts.issue_url || "https://api.github.com/repos/acme/app/issues/42",
    created_at: opts.created_at || "2026-01-15T10:00:00Z",
    updated_at: opts.updated_at || "2026-01-15T10:00:00Z",
    record: makeOverrideRecord([entry], headSha)
  });
}

function approverComment(opts, ruleId, sha) {
  return makeComment({
    login: opts.login || "alice",
    type: opts.type || "User",
    html_url: opts.html_url || "https://github.com/acme/app/pull/42#issuecomment-1001",
    issue_url: opts.issue_url || "https://api.github.com/repos/acme/app/issues/42",
    created_at: opts.created_at || "2026-01-15T10:00:00Z",
    updated_at: opts.updated_at || "2026-01-15T10:00:00Z",
    body: overrideBody(ruleId, sha, opts.reason)
  });
}

async function seedRepo(repoDir) {
  writeFile(repoDir, "README.md", "test\n");
  commitAll(repoDir, { message: "initial", date: "2024-01-01T00:00:00+0000" });
}

// ============================================================
// Override cross-check tests (example 1 cases)
// ============================================================

test("example 1a: matched - unedited approver comment with correct rule and sha", async () => {
  await withRepo("review15c-1a-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({}, "no-host-network", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "matched");
    assert.equal(ev.after.approval, "https://github.com/acme/app/pull/42#issuecomment-1001");
  });
});

test("example 1b: edited - only edited approver comment exists", async () => {
  await withRepo("review15c-1b-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({ updated_at: "2026-01-15T10:05:00Z" }, "no-host-network", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "edited");
    assert.equal(ev.after.approval, "https://github.com/acme/app/pull/42#issuecomment-1001");
  });
});

test("example 1c: no-comment - no approver comment at all", async () => {
  await withRepo("review15c-1c-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "cccccccccccccccccccccccccccccccccccccccc";
    const comments = [botRecord({ ruleId: "no-host-network" }, null, headSha)];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "no-comment");
    assert.equal(ev.after.approval, null);
  });
});

test("example 1d: comment by another user (not the approver)", async () => {
  await withRepo("review15c-1d-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "dddddddddddddddddddddddddddddddddddddddd";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({ login: "bob" }, "no-host-network", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "no-comment");
    assert.equal(ev.after.approval, null);
  });
});

test("example 1e: comment by Bot-type user with the right login (should not match)", async () => {
  await withRepo("review15c-1e-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({ type: "Bot" }, "no-host-network", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "no-comment");
    assert.equal(ev.after.approval, null);
  });
});

test("example 1f: right comment on another PR (different issue_url)", async () => {
  await withRepo("review15c-1f-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "ffffffffffffffffffffffffffffffffffffffff";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment(
        {
          issue_url: "https://api.github.com/repos/acme/app/issues/99",
          html_url: "https://github.com/acme/app/pull/99#issuecomment-1001"
        },
        "no-host-network",
        headSha
      )
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "no-comment");
    assert.equal(ev.after.approval, null);
  });
});

test("example 1g: short SHA in comment (not full 40-char SHA)", async () => {
  await withRepo("review15c-1g-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "1111111111111111111111111111111111111111";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({}, "no-host-network", "1111111")
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "no-comment");
    assert.equal(ev.after.approval, null);
  });
});

test("example 1h: comment created after override timestamp", async () => {
  await withRepo("review15c-1h-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "2222222222222222222222222222222222222222";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment(
        { created_at: "2026-01-15T11:00:00Z", updated_at: "2026-01-15T11:00:00Z" },
        "no-host-network",
        headSha
      )
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "no-comment");
    assert.equal(ev.after.approval, null);
  });
});

test("example 1i: comma-separated rule list covering the event's rule", async () => {
  await withRepo("review15c-1i-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "3333333333333333333333333333333333333333";
    const comments = [
      botRecord({ ruleId: "rule-a" }, null, headSha),
      approverComment({}, "rule-a,rule-b", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "matched");
    assert.equal(ev.after.approval, "https://github.com/acme/app/pull/42#issuecomment-1001");
  });
});

// ============================================================
// Additional tests: text report [UNVERIFIED] marker, summary.unverified, CSV columns
// ============================================================

test("text report: unmatched override gets [UNVERIFIED] marker", async () => {
  await withRepo("review15c-text-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "4444444444444444444444444444444444444444";
    const comments = [botRecord({ ruleId: "no-host-network" }, null, headSha)];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile]);
    assert.equal(result.status, 0);
    const overrideLines = result.stdout.split("\n").filter((line) => / pr-override /.test(line));
    assert.equal(overrideLines.length, 1);
    assert.match(overrideLines[0], /\[UNVERIFIED\]$/);
  });
});

test("text report: matched override does NOT get [UNVERIFIED] marker", async () => {
  await withRepo("review15c-text-matched-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "5555555555555555555555555555555555555555";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({}, "no-host-network", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile]);
    assert.equal(result.status, 0);
    const overrideLines = result.stdout.split("\n").filter((line) => / pr-override /.test(line));
    assert.equal(overrideLines.length, 1);
    assert.doesNotMatch(overrideLines[0], /\[UNVERIFIED\]/);
  });
});

test("summary.prComments.unverified counts unmatched overrides", async () => {
  await withRepo("review15c-summary-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "6666666666666666666666666666666666666666";
    const record2 = makeOverrideRecord([{
      ruleId: "no-privileged-containers",
      entityId: "service:db",
      sha: headSha,
      overriddenBy: "bob",
      reason: "Another hotfix",
      timestamp: "2026-01-16T10:00:00.000Z"
    }], headSha);

    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({}, "no-host-network", headSha),
      makeComment({
        login: "github-actions[bot]",
        type: "Bot",
        html_url: "https://github.com/acme/app/pull/43#issuecomment-2000",
        issue_url: "https://api.github.com/repos/acme/app/issues/43",
        created_at: "2026-01-16T10:00:00Z",
        updated_at: "2026-01-16T10:00:00Z",
        record: record2
      })
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    assert.equal(result.status, 0);
    const doc = JSON.parse(result.stdout);
    assert.equal(doc.summary.prComments.unverified, 1);
  });
});

test("CSV: has verified and approval columns at the end", async () => {
  await withRepo("review15c-csv-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "7777777777777777777777777777777777777777";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      approverComment({}, "no-host-network", headSha)
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--csv"]);
    assert.equal(result.status, 0);
    const lines = result.stdout.trim().split("\n");
    const header = lines[0].split(",");
    assert.equal(header[header.length - 2], "verified");
    assert.equal(header[header.length - 1], "approval");

    const dataRow = lines[1].split(",");
    assert.equal(dataRow[dataRow.length - 2], "matched");
    assert.equal(dataRow[dataRow.length - 1], "https://github.com/acme/app/pull/42#issuecomment-1001");
  });
});

test("CSV: non-pr-override events have empty verified and approval columns", async () => {
  await withRepo("review15c-csv-nonpr-", async (repoDir) => {
    writeFile(repoDir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    commitAll(repoDir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });

    const result = runCli(["policy-log", repoDir, "--csv"]);
    assert.equal(result.status, 0);
    const lines = result.stdout.trim().split("\n");
    const header = lines[0].split(",");
    assert.equal(header[header.length - 2], "verified");
    assert.equal(header[header.length - 1], "approval");

    const dataRow = lines[1].split(",");
    assert.equal(dataRow[dataRow.length - 2], "");
    assert.equal(dataRow[dataRow.length - 1], "");
  });
});

test("prefers unedited match over edited, then earliest created_at", async () => {
  await withRepo("review15c-prefer-", async (repoDir) => {
    await seedRepo(repoDir);

    const headSha = "8888888888888888888888888888888888888888";
    const comments = [
      botRecord({ ruleId: "no-host-network" }, null, headSha),
      // Edited comment (earliest)
      approverComment(
        {
          html_url: "https://github.com/acme/app/pull/42#issuecomment-1001",
          created_at: "2026-01-15T09:00:00Z",
          updated_at: "2026-01-15T09:05:00Z"
        },
        "no-host-network",
        headSha
      ),
      // Unedited but later
      approverComment(
        {
          html_url: "https://github.com/acme/app/pull/42#issuecomment-1002",
          created_at: "2026-01-15T11:00:00Z",
          updated_at: "2026-01-15T11:00:00Z"
        },
        "no-host-network",
        headSha
      ),
      // Unedited and earliest
      approverComment(
        {
          html_url: "https://github.com/acme/app/pull/42#issuecomment-1003",
          created_at: "2026-01-15T08:00:00Z",
          updated_at: "2026-01-15T08:00:00Z"
        },
        "no-host-network",
        headSha
      )
    ];

    const commentsFile = writeCommentsFile(repoDir, comments);

    const result = runCli(["policy-log", repoDir, "--pr-comments", commentsFile, "--json"]);
    const events = prOverrideEvents(result);
    assert.equal(events.length, 1);
    const ev = events[0];

    assert.equal(ev.after.verified, "matched");
    assert.equal(ev.after.approval, "https://github.com/acme/app/pull/42#issuecomment-1003");
  });
});
