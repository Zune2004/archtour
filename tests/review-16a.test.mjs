import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { formatAuditLogText } from "../tools/policy-log.mjs";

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

function commitAll(dir, { message, date }) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", message], {
    GIT_AUTHOR_DATE: date,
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

function auditJson(dir, extra = []) {
  const result = runCli(["policy-log", dir, "--json", ...extra]);
  assert.equal(result.status, 0, `policy-log failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function auditText(dir, extra = []) {
  const result = runCli(["policy-log", dir, ...extra]);
  assert.equal(result.status, 0, `policy-log failed: ${result.stderr}`);
  return result.stdout;
}

function eventsOf(result, sha) {
  return result.events
    .filter((event) => event.commit === sha)
    .map(({ date, commit, author, email, subject, ...rest }) => rest);
}

function exceptionsFile(expires) {
  return `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy database
    owner: "@alice"
    expires: "${expires}"
`;
}

function overrideEventTuple(result) {
  return result.events.map(({ kind, file, key, weakened, before, after }) => ({
    kind,
    file,
    key,
    weakened,
    before,
    after
  }));
}

function currentExceptionTuple(result) {
  return result.current.exceptions.map(({ rule, target, reason, owner, expires, status }) => ({
    rule,
    target,
    reason,
    owner,
    expires,
    status
  }));
}

const GUARDRAILS_MARKER = "<!-- archtour-guardrails -->";

function encodeRecord(record) {
  return Buffer.from(JSON.stringify(record), "utf8").toString("base64url");
}

function botComment(record, opts = {}) {
  return {
    html_url: opts.html_url || "https://github.com/acme/app/pull/1#issuecomment-1",
    issue_url: opts.issue_url || "https://api.github.com/repos/acme/app/issues/1",
    user: { login: opts.login || "github-actions[bot]", type: "Bot" },
    created_at: opts.created_at || "2026-01-15T10:00:00Z",
    updated_at: opts.updated_at || "2026-01-15T10:00:00Z",
    body: `${GUARDRAILS_MARKER}\n<!-- archtour-overrides v1 ${encodeRecord(record)} -->`
  };
}

function writeJsonFile(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
  return file;
}

// ============================================================
// Example 1 (F1): a policy in a subfolder gives the same log as at the root
// ============================================================

test("example 1 - F1: policy-log <repo>/services/api matches the same history at the root", async () => {
  await withRepo("review16a-f1-root-", async (rootDir) => {
    await withRepo("review16a-f1-sub-", async (subDir) => {
      writeFile(rootDir, ".archtour/exceptions.yml", exceptionsFile("2025-12-31"));
      commitAll(rootDir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });
      writeFile(rootDir, ".archtour/exceptions.yml", exceptionsFile("2026-06-30"));
      commitAll(rootDir, { message: "extend exception", date: "2024-02-01T00:00:00+0000" });

      writeFile(subDir, "services/api/README.md", "api\n");
      writeFile(subDir, "services/api/.archtour/exceptions.yml", exceptionsFile("2025-12-31"));
      commitAll(subDir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });
      writeFile(subDir, "services/api/.archtour/exceptions.yml", exceptionsFile("2026-06-30"));
      commitAll(subDir, { message: "extend exception", date: "2024-02-01T00:00:00+0000" });

      const rootResult = auditJson(rootDir);
      const subResult = auditJson(path.join(subDir, "services", "api"));

      assert.deepStrictEqual(overrideEventTuple(subResult), overrideEventTuple(rootResult));
      assert.deepStrictEqual(currentExceptionTuple(subResult), currentExceptionTuple(rootResult));
      assert.deepStrictEqual(
        subResult.events.map((event) => event.file),
        [".archtour/exceptions.yml", ".archtour/exceptions.yml"]
      );
      assert.deepStrictEqual(
        subResult.events.map((event) => [event.kind, event.weakened]),
        [
          ["exception-changed", true],
          ["exception-added", true]
        ]
      );
    });
  });
});

// ============================================================
// Example 2 (F2): an extends path outside .archtour/ is warned about
// ============================================================

test("example 2 - F2: an extends path outside .archtour/ gives exactly one warning", async () => {
  await withRepo("review16a-f2-extends-", async (dir) => {
    writeFile(
      dir,
      ".archtour/rules.yml",
      `version: 1
extends: ["archtour:recommended", "../policies/org.yml"]
rules: []
`
    );
    writeFile(dir, "policies/org.yml", "version: 1\nextends: [\"archtour:recommended\"]\nrules: []\n");
    commitAll(dir, { message: "org policy", date: "2024-01-01T00:00:00+0000" });

    writeFile(
      dir,
      "policies/org.yml",
      `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: "off"
`
    );
    commitAll(dir, { message: "turn off org rule", date: "2024-01-02T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual(result.warnings, [
      'extends "../policies/org.yml" is outside .archtour/; changes to that file are not in this log'
    ]);
  });
});

// ============================================================
// Example 3 (F3): one result builder for both paths
// ============================================================

test("example 3 - F3: a broken tip with --pr-comments keeps current.exceptions null and counts events", async () => {
  await withRepo("review16a-f3-builder-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", exceptionsFile("2025-12-31"));
    commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/exceptions.yml", "exceptions: [\n");
    commitAll(dir, { message: "break exceptions", date: "2024-01-02T00:00:00+0000" });

    const commentsFile = writeJsonFile(dir, "empty-comments.json", []);

    const withoutPr = auditJson(dir);
    const withPr = auditJson(dir, ["--pr-comments", commentsFile]);

    assert.strictEqual(withoutPr.current.exceptions, null);
    assert.strictEqual(withPr.current.exceptions, null);
    assert.deepStrictEqual(withoutPr.summary.byKind, { "exception-added": 1, "parse-error": 1 });
    assert.deepStrictEqual(withPr.summary.byKind, withoutPr.summary.byKind);

    const lines = auditText(dir, ["--pr-comments", commentsFile]).split("\n");
    const currentAt = lines.indexOf("Current exceptions:");
    assert.strictEqual(lines[currentAt + 1], "unknown (tip does not parse)");
    assert.strictEqual(lines[lines.indexOf("Counts by kind: exception-added=1, parse-error=1")], "Counts by kind: exception-added=1, parse-error=1");
    assert.strictEqual(lines[lines.indexOf("Weakened events: 1")], "Weakened events: 1");
  });
});

// ============================================================
// Example 4 (F4, F8): terminal safety and bad records
// ============================================================

test("example 4 - F4: the text report escapes date and commit from a record", () => {
  const date = "\u001b[8m2026-11-20T00:00:00.000Z";
  const commit = "\u001b[8mdeadbeefcafe";
  const result = {
    repo: "repo",
    branch: "HEAD",
    head: "abc",
    since: null,
    until: null,
    asOf: "2026-11-20",
    warnings: [],
    events: [
      {
        date,
        commit,
        author: "mallory",
        email: "",
        subject: "PR #1",
        kind: "pr-override",
        file: "",
        key: "rule-a service:x",
        weakened: true,
        after: {
          reason: "r",
          pr: 1,
          comment: "https://github.com/acme/app/pull/1#issuecomment-1",
          verified: "no-comment",
          approval: null
        }
      }
    ],
    current: { exceptions: [] },
    summary: { byKind: { "pr-override": 1 }, weakened: 1 }
  };

  const lines = formatAuditLogText(result).split("\n");
  const expected =
    "\\u001B[8m2026-11-20T00:00:00.000Z \\u001B[8mdea mallory pr-override rule-a service:x - -> " +
    '{"reason":"r","pr":1,"comment":"https://github.com/acme/app/pull/1#issuecomment-1","verified":"no-comment","approval":null} ' +
    "[WEAKENED] [UNVERIFIED]";
  assert.strictEqual(lines[7], expected);
  assert.strictEqual(lines[7].endsWith(" [UNVERIFIED]"), true);
});

test("example 4 - F8: a bad record timestamp or sha is one parse-error per entry and never crashes", async () => {
  await withRepo("review16a-f8-record-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", "version: 1\nextends: [\"archtour:recommended\"]\nrules: []\n");
    commitAll(dir, { message: "policy", date: "2024-01-01T00:00:00+0000" });

    const badTimestamp = "\u001b[8m2026-11-20T00:00:00.000Z";
    const goodSha = "a".repeat(40);
    const comment = botComment(
      {
        v: 1,
        headSha: goodSha,
        overrides: [
          {
            ruleId: "rule-a",
            entityId: "service:x",
            sha: goodSha,
            overriddenBy: "alice",
            reason: "r",
            timestamp: badTimestamp
          },
          {
            ruleId: "rule-b",
            entityId: "service:y",
            sha: 123,
            overriddenBy: "alice",
            reason: "r",
            timestamp: "2026-11-20T00:00:00.000Z"
          }
        ]
      },
      { html_url: "https://github.com/acme/app/pull/9#issuecomment-90" }
    );
    const commentsFile = writeJsonFile(dir, "comments.json", [comment]);

    const result = auditJson(dir, ["--pr-comments", commentsFile]);
    const parseErrors = result.events.filter((event) => event.kind === "parse-error");
    assert.deepStrictEqual(
      parseErrors.map((event) => [event.kind, event.file, event.key, event.weakened, event.message]),
      [
        [
          "parse-error",
          "pr-comments",
          "https://github.com/acme/app/pull/9#issuecomment-90",
          null,
          "override entry 1: timestamp is not an ISO date-time"
        ],
        [
          "parse-error",
          "pr-comments",
          "https://github.com/acme/app/pull/9#issuecomment-90",
          null,
          "override entry 2: sha is not a full commit SHA"
        ]
      ]
    );
    assert.deepStrictEqual(result.events.filter((event) => event.kind === "pr-override"), []);
  });
});

// ============================================================
// Example 5 (F6): weakened exactly like check's diffPolicy
// ============================================================

test("example 5 - F6: removing a level off override of a pack rule is not weakened", async () => {
  await withRepo("review16a-f6-off-", async (dir) => {
    writeFile(
      dir,
      ".archtour/rules.yml",
      `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: "off"
`
    );
    commitAll(dir, { message: "turn off pack rule", date: "2024-01-01T00:00:00+0000" });

    writeFile(dir, ".archtour/rules.yml", "version: 1\nextends: [\"archtour:recommended\"]\nrules: []\n");
    const c2 = commitAll(dir, { message: "remove the override", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "rule-removed",
        file: ".archtour/rules.yml",
        key: "no-host-network",
        weakened: false,
        before: { level: "off", enforce_from: null, owners: null, adjustable: null }
      }
    ]);
  });
});

test("example 5 - F6: removing service:db while adding service:db2 only weakens the addition", async () => {
  await withRepo("review16a-f6-target-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", exceptionsFile("2025-12-31"));
    commitAll(dir, { message: "exception for db", date: "2024-01-01T00:00:00+0000" });

    writeFile(
      dir,
      ".archtour/exceptions.yml",
      `exceptions:
  - rule: no-privileged-containers
    target: service:db2
    reason: legacy database
    owner: "@alice"
    expires: "2025-12-31"
`
    );
    const c2 = commitAll(dir, { message: "move the exception to db2", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "exception-removed",
        file: ".archtour/exceptions.yml",
        key: "no-privileged-containers service:db",
        weakened: false,
        before: { reason: "legacy database", owner: "@alice", expires: "2025-12-31" }
      },
      {
        kind: "exception-added",
        file: ".archtour/exceptions.yml",
        key: "no-privileged-containers service:db2",
        weakened: true,
        after: { reason: "legacy database", owner: "@alice", expires: "2025-12-31" }
      }
    ]);
  });
});

// ============================================================
// Example 6 (F9b): an empty export is never silent
// ============================================================

test("example 6 - F9b: an empty export warns with the file as given and zero comments read", async () => {
  await withRepo("review16a-f9b-empty-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", "version: 1\nextends: [\"archtour:recommended\"]\nrules: []\n");
    commitAll(dir, { message: "policy", date: "2024-01-01T00:00:00+0000" });

    const commentsFile = writeJsonFile(dir, "comments.json", []);

    const result = auditJson(dir, ["--pr-comments", commentsFile]);
    assert.deepStrictEqual(result.warnings, [
      `no Archtour PR comments from github-actions[bot] in ${commentsFile} (0 comments read); check --bot-login`
    ]);
    assert.deepStrictEqual(result.summary.prComments, { read: 0, botComments: 0, records: 0, unverified: 0 });
  });
});
