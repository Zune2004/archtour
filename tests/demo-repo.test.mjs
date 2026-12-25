import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repoRoot, "tools", "cli.mjs");
const demoDir = path.join(repoRoot, "examples", "demo-repo");
const baseArg = "examples/demo-repo/base";
const headArg = "examples/demo-repo/head";

const EXPECTED_RULE_IDS = [
  "db-field-made-required",
  "no-all-interfaces-port-binding",
  "no-api-route-removed",
  "sql-no-drop-column",
  "sql-not-null-without-default",
];

const RISKY_FILES = [
  "openapi.yaml",
  "docker-compose.yml",
  "prisma/migrations/20260101000002_drop_bio_require_note/migration.sql",
  "prisma/schema.prisma",
];

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function assertNoLocalPaths(text, extraPaths = []) {
  const markers = [
    repoRoot,
    repoRoot.replaceAll("\\", "/"),
    os.homedir(),
    os.homedir().replaceAll("\\", "/"),
    os.tmpdir(),
    os.tmpdir().replaceAll("\\", "/"),
    ...extraPaths,
  ];
  for (const marker of markers) {
    assert.equal(text.includes(marker), false, `output must not contain local path ${marker}`);
  }
  assert.equal(/(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/.test(text), false, "output must not contain a drive-letter path");
  assert.equal(text.includes("file://"), false, "output must not contain a file:// URL");
}

function parseReadmeCommands(markdown) {
  const blocks = [];
  const blockRe = /^```bash[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;
  let match;
  while ((match = blockRe.exec(markdown)) !== null) blocks.push(match[1]);

  const commands = [];
  for (const block of blocks) {
    let expected = null;
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") continue;
      if (line.startsWith("#")) {
        const annotation = /^#\s*expect-exit:\s*(0|nonzero)\s*$/.exec(line);
        if (annotation) expected = annotation[1];
        continue;
      }
      if (line.startsWith("node tools/cli.mjs ")) {
        assert.notEqual(expected, null, `missing "# expect-exit:" annotation before: ${line}`);
        commands.push({ line, expected });
      }
    }
  }
  return commands;
}

test("example 1: check base..head --json exits non-zero and reports the exact set of rule ids", () => {
  const result = runCli(["check", baseArg, headArg, "--json"]);
  assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
  assert.equal(result.status, 2, `expected exit 2 (soft findings), got ${result.status}\nstderr:\n${result.stderr}`);

  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.exitCode, result.status);
  assert.equal(parsed.findings.length, 5);
  for (const finding of parsed.findings) {
    assert.equal(typeof finding.ruleId, "string");
    assert.notEqual(finding.ruleId, "");
  }
  const ruleIds = [...new Set(parsed.findings.map((finding) => finding.ruleId))].sort();
  assert.deepEqual(ruleIds, EXPECTED_RULE_IDS);
});

test("example 2: check base..base exits 0 with zero findings", () => {
  const result = runCli(["check", baseArg, baseArg, "--json"]);
  assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
  assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr:\n${result.stderr}`);

  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.exitCode, 0);
  assert.deepEqual(parsed.findings, []);
  assert.equal(parsed.summary.total, 0);
});

test("example 3: human output names each risky file as a relative path and no absolute local path", () => {
  const result = runCli(["check", baseArg, headArg]);
  assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
  assert.equal(result.status, 2, `expected exit 2, got ${result.status}\nstderr:\n${result.stderr}`);

  const named = RISKY_FILES.filter((file) => result.stdout.includes(file));
  assert.deepEqual(named, RISKY_FILES);
  assertNoLocalPaths(result.stdout);
  assertNoLocalPaths(result.stderr);
});

test("example 4: every node tools/cli.mjs command in README fenced bash blocks exits as the README says", () => {
  const markdown = fs.readFileSync(path.join(demoDir, "README.md"), "utf8");
  const commands = parseReadmeCommands(markdown);
  assert.equal(commands.length, 3);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-demo-readme-"));
  try {
    for (const command of commands) {
      const tokens = command.line.split(/\s+/);
      assert.equal(tokens[0], "node");
      assert.equal(tokens[1], "tools/cli.mjs");
      const args = tokens.slice(2);
      const outIndex = args.indexOf("-o");
      if (outIndex !== -1) args[outIndex + 1] = path.join(tmp, "demo.json");

      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(result.error, undefined, `spawn failed for "${command.line}": ${result.error}`);
      if (command.expected === "0") {
        assert.equal(
          result.status,
          0,
          `"${command.line}" should exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
      } else {
        assert.notEqual(
          result.status,
          0,
          `"${command.line}" should exit non-zero, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        );
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("example 5: scan head writes one JSON spec under 2 MB with no absolute local path", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-demo-scan-"));
  try {
    const out = path.join(tmp, "demo.json");
    const result = runCli(["scan", headArg, "-o", out]);
    assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
    assert.equal(
      result.status,
      0,
      `scan should exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );

    assert.deepEqual(fs.readdirSync(tmp), ["demo.json"]);
    const stat = fs.statSync(out);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.size < 2 * 1024 * 1024, true, `spec file is ${stat.size} bytes`);

    const html = fs.readFileSync(out, "utf8");
    assert.equal(Array.isArray(JSON.parse(html).nodes), true, "spec must have a nodes array");
    assertNoLocalPaths(html, [tmp, tmp.replaceAll("\\", "/")]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the root README quickstart shows one pass and one block that hold", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  const quickstart = readme.slice(readme.indexOf("## Quickstart"));
  const shown = [...quickstart.matchAll(/^node tools\/cli\.mjs (check examples\S* \S+).*exit code (\d)/gm)];
  assert.deepEqual(shown.map((m) => m[2]), ["0", "2"]);
  for (const [, args, code] of shown) assert.equal(runCli(args.split(" ")).status, Number(code), args);
});
