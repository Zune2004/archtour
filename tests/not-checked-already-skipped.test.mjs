import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CLI = path.resolve("tools/cli.mjs");
const SKIP_HELM = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0
  ? false
  : "helm not installed";
const CHART_VALUES = "charts/app/values.yaml";
const CHART_TEMPLATE = "charts/app/templates/config.yaml";
const OVER_CAP_FILE = "docker-compose.yml";
const SIZE_CAP = ["--max-file-size", "1"];
const ORIGINAL_OVER_CAP = "services:\n  web:\n    image: nginx:1.20\n# " + "x".repeat(1024 * 1024) + "\n";
// The scanner fingerprints oversized files by byte length.
const EDITED_OVER_CAP = ORIGINAL_OVER_CAP + "# edited\n";

function chart(values) {
  return {
    "charts/app/Chart.yaml": "apiVersion: v2\nname: app\nversion: 0.1.0\n",
    [CHART_VALUES]: values,
    [CHART_TEMPLATE]: `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
data:
  url: {{ required "x is required" .Values.url | quote }}
`,
  };
}

function rulePolicy(id, level) {
  return {
    ".archtour/rules.yml": `version: 1
extends: [archtour:recommended]
rules:
  - id: ${id}
    level: ${level}
`,
  };
}

function writeTree(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

function runCheck(t, baseFiles, headFiles, flags = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-not-checked-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, "base");
  const head = path.join(root, "head");
  writeTree(base, baseFiles);
  writeTree(head, headFiles);

  const run = spawnSync(process.execPath, [CLI, "check", base, head, "--json", ...flags], {
    encoding: "utf8",
  });
  assert.equal(run.error, undefined);
  assert.equal(run.signal, null);
  assert.notEqual(run.stdout.trim(), "", run.stderr);
  return { status: run.status, findings: JSON.parse(run.stdout).findings };
}

function git(repo, ...args) {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
}

// The GitHub Action path: two commits, `check <repo> --changed-from HEAD~1`. Helm charts are rendered here.
function runGitCheck(t, baseFiles, headFiles) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-not-checked-git-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-q", "-b", "main");
  writeTree(repo, baseFiles);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  writeTree(repo, headFiles);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "head");

  const run = spawnSync(process.execPath, [CLI, "check", repo, "--changed-from", "HEAD~1", "--json"], { encoding: "utf8" });
  assert.equal(run.error, undefined);
  assert.notEqual(run.stdout.trim(), "", run.stderr);
  return { status: run.status, findings: JSON.parse(run.stdout).findings };
}

function assertOutcome(run, status, ruleIds) {
  assert.deepEqual(
    { status: run.status, ruleIds: run.findings.map(finding => finding.ruleId).sort() },
    { status, ruleIds },
  );
}

test("git mode: edited Helm values in a chart that did not render in the base are advisory", { skip: SKIP_HELM }, t => {
  const run = runGitCheck(t, chart("replicaCount: 1\n"), chart("replicaCount: 2\n"));

  assertOutcome(run, 0, ["file-not-checked"]);
  const [finding] = run.findings;
  assert.equal(finding.source.file, CHART_VALUES);
  assert.equal(finding.level, "advisory");
  assert.equal(finding.message.includes("already not checked in the base"), true, finding.message);
});

test("git mode: a chart that rendered in the base and fails in the head still blocks", { skip: SKIP_HELM }, t => {
  const run = runGitCheck(t, chart("replicaCount: 1\nurl: https://example.invalid\n"), chart("replicaCount: 1\n"));

  assertOutcome(run, 2, ["changed-file-not-checked"]);
  const [finding] = run.findings;
  assert.equal(finding.source.file, CHART_VALUES);
  assert.equal(finding.level, "soft");
});

test("A new unreadable Helm chart blocks", { skip: SKIP_HELM }, t => {
  const run = runCheck(t, {}, chart("replicaCount: 1\n"));

  // Two-folder mode (T-143): a new chart reports every one of its files that was not rendered, not only the template.
  assertOutcome(run, 2, ["changed-file-not-checked", "changed-file-not-checked", "changed-file-not-checked"]);
  assert.deepEqual(
    run.findings.map(finding => [finding.source.file, finding.level]).sort(),
    [["charts/app/Chart.yaml", "soft"], [CHART_TEMPLATE, "soft"], [CHART_VALUES, "soft"]],
  );
});

test("An edited file already over the size cap is advisory", t => {
  const run = runCheck(t, { [OVER_CAP_FILE]: ORIGINAL_OVER_CAP }, { [OVER_CAP_FILE]: EDITED_OVER_CAP }, SIZE_CAP);

  assertOutcome(run, 0, ["file-not-checked"]);
  const [finding] = run.findings;
  assert.equal(finding.source.file, OVER_CAP_FILE);
  assert.equal(finding.level, "advisory");
  assert.equal(finding.message.includes("already not checked in the base"), true, finding.message);
});

test("A new file over the size cap blocks", t => {
  const run = runCheck(t, {}, { [OVER_CAP_FILE]: ORIGINAL_OVER_CAP }, SIZE_CAP);

  assertOutcome(run, 2, ["changed-file-not-checked"]);
  const [finding] = run.findings;
  assert.equal(finding.source.file, OVER_CAP_FILE);
  assert.equal(finding.level, "soft");
});

test("An unchanged unreadable file is silent", t => {
  const files = { [OVER_CAP_FILE]: ORIGINAL_OVER_CAP };
  const run = runCheck(t, files, files, SIZE_CAP);

  assertOutcome(run, 0, []);
});

test("Base policy can turn off the advisory for an already skipped file", t => {
  const policy = rulePolicy("file-not-checked", "off");
  const run = runCheck(
    t,
    { ...policy, [OVER_CAP_FILE]: ORIGINAL_OVER_CAP },
    { ...policy, [OVER_CAP_FILE]: EDITED_OVER_CAP },
    SIZE_CAP,
  );

  assertOutcome(run, 0, []);
});

test("Base policy can lower a new unreadable Helm chart finding to advisory", { skip: SKIP_HELM }, t => {
  const policy = rulePolicy("changed-file-not-checked", "advisory");
  const run = runCheck(t, policy, { ...policy, ...chart("replicaCount: 1\n") });

  assertOutcome(run, 0, ["changed-file-not-checked", "changed-file-not-checked", "changed-file-not-checked"]);
  assert.deepEqual(
    run.findings.map(finding => [finding.source.file, finding.level]).sort(),
    [["charts/app/Chart.yaml", "advisory"], [CHART_TEMPLATE, "advisory"], [CHART_VALUES, "advisory"]],
  );
});
