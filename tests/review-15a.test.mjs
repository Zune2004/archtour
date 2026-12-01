import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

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
  git(dir, ["commit", "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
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

function auditJson(dir) {
  const result = spawnSync(process.execPath, [CLI, "policy-log", dir, "--json"], { encoding: "utf8" });
  assert.strictEqual(result.status, 0, `policy-log failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

// The events of one commit without the commit fields, in report order.
function eventsOf(result, sha) {
  return result.events
    .filter((event) => event.commit === sha)
    .map(({ date, commit, author, email, subject, ...rest }) => rest);
}

// ============================================================
// Example 1: weakened comes from check's own policy diff (diffPolicy)
// ============================================================

test("example 1 - F1: adding level: off to a pack rule is weakened", async () => {
  await withRepo("review15a-f1-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules: []
`);
    commitAll(dir, { message: "initial rules", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: "off"
`);
    const c2 = commitAll(dir, { message: "turn off no-host-network", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "rule-added",
        file: ".archtour/rules.yml",
        key: "no-host-network",
        weakened: true,
        after: { level: "off", enforce_from: null, owners: null, adjustable: null }
      }
    ]);
  });
});

test("example 1 - F2: narrowing 'on' of a hard rule is weakened", async () => {
  await withRepo("review15a-f2-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: hard
    on: ["service.host_network_enabled", "service.privileged_enabled"]
`);
    commitAll(dir, { message: "initial rule", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: hard
    on: ["service.host_network_enabled"]
`);
    const c2 = commitAll(dir, { message: "narrow on list", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "policy-loosened",
        file: ".archtour/",
        key: "no-host-network",
        weakened: true,
        message: 'Rule "no-host-network" changed: on'
      }
    ]);
  });
});

test("example 1 - F4: weakening inside an extends file (.archtour/org.yml) is weakened", async () => {
  await withRepo("review15a-f4-", async (dir) => {
    writeFile(dir, ".archtour/org.yml", `version: 1
extends: ["archtour:recommended"]
rules: []
`);
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["./org.yml"]
rules: []
`);
    commitAll(dir, { message: "initial org and rules", date: "2024-01-01T00:00:00+0000" });
    // Orchestrator: two adjustable pack rules; check ignores level changes to a rule with adjustable: false.
    writeFile(dir, ".archtour/org.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-db-model-removed
    level: "off"
  - id: no-db-field-removed
    level: "off"
`);
    const c2 = commitAll(dir, { message: "turn off two pack rules in org.yml", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "policy-loosened",
        file: ".archtour/",
        key: "no-db-model-removed",
        weakened: true,
        message: 'Rule "no-db-model-removed" level loosened from soft to off'
      },
      {
        kind: "policy-loosened",
        file: ".archtour/",
        key: "no-db-field-removed",
        weakened: true,
        message: 'Rule "no-db-field-removed" level loosened from soft to off'
      }
    ]);
  });
});

test("example 1 - F15: a change to .archtour/helm.yml is weakened", async () => {
  await withRepo("review15a-f15-", async (dir) => {
    writeFile(dir, ".archtour/helm.yml", `values:
  image: "nginx:1.20"
dependencies: []
`);
    commitAll(dir, { message: "initial helm.yml", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/helm.yml", `values:
  image: "nginx:1.21"
dependencies: []
`);
    const c2 = commitAll(dir, { message: "update helm image", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "policy-loosened",
        file: ".archtour/",
        key: "policy:.archtour",
        weakened: true,
        message: 'Config "helm.yml" changed'
      }
    ]);
  });
});

test("example 1 - a rule tightened soft -> hard is not weakened", async () => {
  await withRepo("review15a-tightened-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: soft
    on: ["service.host_network_enabled"]
`);
    commitAll(dir, { message: "soft rule", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: hard
    on: ["service.host_network_enabled"]
`);
    const c2 = commitAll(dir, { message: "tighten to hard", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "rule-changed",
        file: ".archtour/rules.yml",
        key: "no-host-network",
        weakened: false,
        before: { level: "soft" },
        after: { level: "hard" }
      }
    ]);
  });
});

test("example 1 - an exception expiry moved earlier is not weakened", async () => {
  await withRepo("review15a-expiry-earlier-", async (dir) => {
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-12-31"
`);
    commitAll(dir, { message: "add exception", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/exceptions.yml", `exceptions:
  - rule: no-privileged-containers
    target: service:db
    reason: legacy
    owner: "@alice"
    expires: "2025-06-30"
`);
    const c2 = commitAll(dir, { message: "move expiry earlier", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "exception-changed",
        file: ".archtour/exceptions.yml",
        key: "no-privileged-containers service:db",
        weakened: false,
        before: { expires: "2025-12-31" },
        after: { expires: "2025-06-30" }
      }
    ]);
  });
});

// ============================================================
// Example 2: F3 - after a parse error, compare with the last version that parsed
// ============================================================

test("example 2 - F3: valid -> broken -> fixed with hard -> warn shows the downgrade as weakened", async () => {
  await withRepo("review15a-f3-", async (dir) => {
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: hard
    on: ["service.host_network_enabled"]
  - id: no-all-interfaces-port-binding
    level: soft
    on: ["service.port_published", "compose.port_exposed"]
`);
    commitAll(dir, { message: "valid rules", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", `version: 1
rules: [
`);
    const c2 = commitAll(dir, { message: "break rules", date: "2024-01-02T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", `version: 1
extends: ["archtour:recommended"]
rules:
  - id: no-host-network
    level: warn
    on: ["service.host_network_enabled"]
  - id: no-all-interfaces-port-binding
    level: soft
    on: ["service.port_published", "compose.port_exposed"]
`);
    const c3 = commitAll(dir, { message: "fix and downgrade", date: "2024-01-03T00:00:00+0000" });

    const result = auditJson(dir);
    // Only the downgrade: the unchanged rule is not listed as rule-added.
    assert.deepStrictEqual(eventsOf(result, c3), [
      {
        kind: "rule-changed",
        file: ".archtour/rules.yml",
        key: "no-host-network",
        weakened: true,
        before: { level: "hard" },
        after: { level: "warn" }
      }
    ]);
    const broken = eventsOf(result, c2);
    assert.strictEqual(broken.length, 1);
    const { message, ...rest } = broken[0];
    assert.deepStrictEqual(rest, { kind: "parse-error", file: ".archtour/rules.yml", key: "", weakened: null });
    assert.match(message, /^Failed to parse YAML: /);
  });
});

// ============================================================
// Example 3: F13 - baseline.json in the {"rules": {...}} form
// ============================================================

test("example 3 - F13: baseline.json in the rules form is read like the flat form", async () => {
  await withRepo("review15a-f13-", async (dir) => {
    writeFile(dir, ".archtour/baseline.json", JSON.stringify({ rules: { "rule-a": 2 } }, null, 2) + "\n");
    commitAll(dir, { message: "initial baseline", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/baseline.json", JSON.stringify({ rules: { "rule-a": 5 } }, null, 2) + "\n");
    const c2 = commitAll(dir, { message: "raise baseline", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "baseline-raised",
        file: ".archtour/baseline.json",
        key: "rule-a",
        weakened: true,
        before: 2,
        after: 5
      }
    ]);
  });
});

// Orchestrator (T-136a review): check reports any "extends" change under ruleId "policy:.archtour"; the extends-changed
// event carries that verdict and no second policy-loosened event repeats it.
test("example 1 - an extends change is one extends-changed event, weakened like check", async () => {
  await withRepo("review15a-extends-", async (dir) => {
    writeFile(dir, ".archtour/org.yml", "version: 1\nrules: []\n");
    writeFile(dir, ".archtour/rules.yml", "version: 1\nextends: [\"archtour:recommended\"]\nrules: []\n");
    commitAll(dir, { message: "pack only", date: "2024-01-01T00:00:00+0000" });
    writeFile(dir, ".archtour/rules.yml", "version: 1\nextends: [\"archtour:recommended\", \"./org.yml\"]\nrules: []\n");
    const c2 = commitAll(dir, { message: "add org.yml", date: "2024-01-02T00:00:00+0000" });

    assert.deepStrictEqual(eventsOf(auditJson(dir), c2), [
      {
        kind: "extends-changed",
        file: ".archtour/rules.yml",
        key: "extends",
        weakened: true,
        before: ["archtour:recommended"],
        after: ["archtour:recommended", "./org.yml"]
      }
    ]);
  });
});
