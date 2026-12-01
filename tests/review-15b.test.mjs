import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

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
  // Write message to a file to handle control characters
  const msgFile = path.join(dir, ".git", "COMMIT_MSG");
  fs.writeFileSync(msgFile, message, "utf8");
  git(dir, ["commit", "-F", msgFile], {
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: author,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_DATE: date
  });
  fs.unlinkSync(msgFile);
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

function auditCsv(dir, extra = []) {
  const result = runCli(["policy-log", dir, "--csv", ...extra]);
  assert.equal(result.status, 0, `policy-log failed: ${result.stderr}`);
  return result.stdout;
}

// Orchestrator (T-136b review): exact values only. Each policy commit once, with its exact metadata, newest first.
function commitsOf(result) {
  const seen = new Map();
  for (const event of result.events) {
    if (!seen.has(event.commit)) {
      seen.set(event.commit, { commit: event.commit, author: event.author, email: event.email, subject: event.subject });
    }
  }
  return [...seen.values()];
}

// Valid policies only (pack rule ids), so `check` can load every commit and no invalid-policy warning appears.
const RULES_0 = `version: 1
extends: ["archtour:recommended"]
rules: []
`;
const RULES_1 = `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: "off"
`;
const RULES_2 = `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: "off"
  - id: no-db-model-removed
    level: "off"
`;

// ============================================================
// Example 1: Safe git parsing (F5, F6)
// ============================================================

test("example 1 - F5: U+001E in a commit subject does not hide or shift commits", async () => {
  await withRepo("review15b-f5-subject-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", RULES_0);
    const c1 = commitAll(dir, { message: "normal commit", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", RULES_1);
    const c2 = commitAll(dir, { message: "commit with \u001E record separator", date: "2024-01-02T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", RULES_2);
    const c3 = commitAll(dir, { message: "third commit", date: "2024-01-03T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual(commitsOf(result), [
      { commit: c3, author: AUTHOR, email: EMAIL, subject: "third commit" },
      { commit: c2, author: AUTHOR, email: EMAIL, subject: "commit with \u001E record separator" },
      { commit: c1, author: AUTHOR, email: EMAIL, subject: "normal commit" }
    ]);
    assert.deepStrictEqual(result.warnings, []);
  });
});

test("example 1 - F6: U+001F in an author name does not forge email or subject", async () => {
  await withRepo("review15b-f6-author-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", RULES_0);
    const c1 = commitAll(dir, { message: "normal commit", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", RULES_1);
    const c2 = commitAll(dir, {
      message: "commit with weird author",
      date: "2024-01-02T00:00:00+0000",
      author: "Alice\u001Fevil@example.com\u001Fforged subject"
    });
    writeFile(dir, ".archtour/rules.yml", RULES_2);
    const c3 = commitAll(dir, { message: "third commit", date: "2024-01-03T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual(commitsOf(result), [
      { commit: c3, author: AUTHOR, email: EMAIL, subject: "third commit" },
      { commit: c2, author: "Alice\u001Fevil@example.com\u001Fforged subject", email: EMAIL, subject: "commit with weird author" },
      { commit: c1, author: AUTHOR, email: EMAIL, subject: "normal commit" }
    ]);
    assert.deepStrictEqual(result.warnings, []);
  });
});

test("example 1 - a commit that changes two policy files keeps both files' events", async () => {
  await withRepo("review15b-two-files-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", RULES_0);
    commitAll(dir, { message: "rules", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-host-network
    target: service:a
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    writeFile(dir, ".archtour/rules.yml", RULES_1);
    const c2 = commitAll(dir, { message: "exception and rule", date: "2024-01-02T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual(
      result.events.filter((event) => event.commit === c2).map((event) => [event.kind, event.file, event.key]),
      [
        ["exception-added", ".archtour/exceptions.yml", "no-host-network service:a"],
        ["rule-added", ".archtour/rules.yml", "no-host-network"]
      ]
    );
  });
});

// ============================================================
// Example 2: Warnings
// ============================================================

test("example 2 - F7: a shallow clone gives the shallow-clone warning, first in the text report", async () => {
  await withRepo("review15b-f7-shallow-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", RULES_0);
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", RULES_1);
    commitAll(dir, { message: "weaken", date: "2024-01-02T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", RULES_2);
    const c3 = commitAll(dir, { message: "weaken more", date: "2024-01-03T00:00:00+0000" });

    const shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), "review15b-f7-shallow-clone-"));
    try {
      execFileSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(dir).href, shallowDir], { encoding: "utf8" });
      const warning = `shallow clone: history before ${c3.slice(0, 7)} is missing; run git fetch --unshallow for a complete log`;

      const result = auditJson(shallowDir);
      assert.deepStrictEqual(result.warnings, [warning]);
      assert.strictEqual(Object.hasOwn(result.summary, "prComments"), false);
      assert.deepStrictEqual(Object.keys(result).slice(-2), ["summary", "warnings"]);

      const lines = auditText(shallowDir).split("\n");
      assert.deepStrictEqual(lines.slice(5, 10), ["", "Warnings:", `  - ${warning}`, "", "Events (newest first):"]);

      const csvLines = auditCsv(shallowDir).trimEnd().split("\n");
      // T-136c: CSV rows gained the verified and approval columns.
      assert.strictEqual(csvLines[csvLines.length - 1], `,,,,,warning,,,,,,${warning},,`);
    } finally {
      fs.rmSync(shallowDir, { recursive: true, force: true });
    }
  });
});

test("example 2 - F8: --max-commits reached gives the exact count of hidden policy commits", async () => {
  await withRepo("review15b-f8-maxcommits-", async (dir) => {
    for (let i = 1; i <= 5; i++) {
      writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-host-network
    target: service:a
    reason: legacy
    owner: "@alice"
    expires: "2025-0${i}-01"
`);
      commitAll(dir, { message: `expiry ${i}`, date: `2024-01-0${i}T00:00:00+0000` });
    }

    assert.deepStrictEqual(auditJson(dir, ["--max-commits", "2"]).warnings, [
      "--max-commits 2 reached: 3 older policy commits not shown"
    ]);
    assert.deepStrictEqual(auditJson(dir, ["--max-commits", "5"]).warnings, []);
  });
});

test("example 2 - F9: an unparsable tip exceptions file makes current exceptions unknown", async () => {
  await withRepo("review15b-f9-tip-exceptions-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/exceptions.yml", "exceptions: [\n");
    commitAll(dir, { message: "break exceptions", date: "2024-01-02T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual(result.warnings, [
      ".archtour/exceptions.yml at the branch tip does not parse; current exceptions are unknown"
    ]);
    assert.strictEqual(result.current.exceptions, null);

    const lines = auditText(dir).split("\n");
    const at = lines.indexOf("Current exceptions:");
    assert.strictEqual(lines[at + 1], "unknown (tip does not parse)");

    // The tip is the branch tip also when --since leaves the breaking commit out.
    assert.deepStrictEqual(auditJson(dir, ["--until", "2024-01-01T12:00:00Z"]).warnings, [
      ".archtour/exceptions.yml at the branch tip does not parse; current exceptions are unknown"
    ]);
  });
});

test("example 2 - F9: an unparsable tip rules or baseline file is named", async () => {
  await withRepo("review15b-f9-tip-rules-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", RULES_0);
    writeFile(dir, ".archtour/baseline.json", "{\"no-host-network\": 2}\n");
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", "version: 1\nrules: [\n");
    writeFile(dir, ".archtour/baseline.json", "{ invalid json");
    commitAll(dir, { message: "break both", date: "2024-01-02T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual([...result.warnings].sort(), [
      ".archtour/baseline.json at the branch tip does not parse",
      ".archtour/rules.yml at the branch tip does not parse"
    ]);
    assert.deepStrictEqual(result.current.exceptions, []);
  });
});

test("example 2 - F10: no Archtour comment from the bot login gives a warning and the counts", async () => {
  await withRepo("review15b-f10-nobot-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", RULES_0);
    commitAll(dir, { message: "initial", date: "2024-01-01T00:00:00+0000" });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "review15b-f10-comments-"));
    try {
      const file = path.join(tmp, "comments.json");
      fs.writeFileSync(file, JSON.stringify([
        {
          html_url: "https://github.com/acme/app/pull/1#issuecomment-100",
          issue_url: "https://api.github.com/repos/acme/app/issues/1",
          user: { login: "github-actions[bot]", type: "Bot" },
          created_at: "2026-01-15T10:00:00Z",
          updated_at: "2026-01-15T10:00:00Z",
          body: "Just a regular comment without marker"
        }
      ]));

      const result = auditJson(dir, ["--pr-comments", file]);
      assert.deepStrictEqual(result.warnings, [
        `no Archtour PR comments from github-actions[bot] in ${file} (1 comments read); check --bot-login`
      ]);
      assert.deepStrictEqual(result.summary.prComments, { read: 1, botComments: 0, records: 0, unverified: 0 }); // T-136c: + unverified
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

test("example 2 - a commit whose .archtour/ check cannot load gives the invalid-policy warning", async () => {
  await withRepo("review15b-invalid-policy-", async (dir) => {
    // The reviewer's A10/A11 shape: org.yml overrides a pack rule without `on` and without extending the pack.
    writeFile(dir, ".archtour/org.yml", "version: 1\nrules:\n  - id: no-db-model-removed\n    level: advisory\n");
    writeFile(dir, ".archtour/rules.yml", "version: 1\nextends: [archtour:recommended, ./org.yml]\nrules: []\n");
    commitAll(dir, { message: "org policy", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/org.yml", "version: 1\nrules:\n  - id: no-db-model-removed\n    level: \"off\"\n");
    const c2 = commitAll(dir, { message: "org policy update", date: "2024-01-02T00:00:00+0000" });

    const result = auditJson(dir);
    assert.deepStrictEqual(result.warnings, [
      `${c2.slice(0, 7)} .archtour/ is not a valid policy for check (Invalid rules configuration in ".archtour/rules.yml": Rule "no-db-model-removed" is missing required field "on"); weakening for this commit is judged from file changes only`
    ]);
    assert.deepStrictEqual(result.events.filter((event) => event.commit === c2), []);
  });
});

// ============================================================
// Example 3: Terminal safety (F12)
// ============================================================

test("example 3 - F12: the text report escapes control characters; JSON and CSV keep them", async () => {
  await withRepo("review15b-f12-terminal-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: "escaped \\u001b[31m red"
    owner: "@alice"
    expires: "2025-12-31"
`);
    const c1 = commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000", author: "Bob\u0085Evil" });
    const short = c1.slice(0, 7);

    const result = auditJson(dir, ["--as-of", "2025-01-01"]);
    assert.strictEqual(result.events[0].author, "Bob\u0085Evil");
    assert.strictEqual(result.current.exceptions[0].reason, "escaped \u001b[31m red");

    const lines = auditText(dir, ["--as-of", "2025-01-01"]).split("\n");
    assert.deepStrictEqual(lines.slice(6), [
      "Events (newest first):",
      `2024-01-01T00:00:00.000Z ${short} Bob\\u0085Evil exception-added no-privileged-containers service:db - -> ` +
        `{"reason":"escaped \\u001b[31m red","owner":"@alice","expires":"2025-12-31"} [WEAKENED]`,
      "",
      "Current exceptions:",
      "RULE | TARGET | REASON | OWNER | EXPIRES | STATUS | ADDED",
      `no-privileged-containers | service:db | escaped \\u001B[31m red | @alice | 2025-12-31 | active | ${short}`,
      "",
      "Counts by kind: exception-added=1",
      "Weakened events: 1",
      ""
    ]);

    const csvLines = auditCsv(dir, ["--as-of", "2025-01-01"]).trimEnd().split("\n");
    assert.strictEqual(csvLines.length, 2);
    assert.match(csvLines[1], new RegExp(`^2024-01-01T00:00:00\\.000Z,${c1},Bob\u0085Evil,alice@example\\.com,add exception,exception-added,`));
  });
});
