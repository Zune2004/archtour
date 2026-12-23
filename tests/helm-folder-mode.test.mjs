import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../tools/cli.mjs", import.meta.url));
const CHART_DIR = "charts/app";
const CHART_FILE = `${CHART_DIR}/Chart.yaml`;
const VALUES_FILE = `${CHART_DIR}/values.yaml`;
const TEMPLATE_FILE = `${CHART_DIR}/templates/config.yaml`;
const CHART = "apiVersion: v2\nname: app\nversion: 0.1.0\n";
const VALUES = "replicaCount: 1\nurl: https://example.invalid\n";
const VALUES_WITHOUT_URL = "replicaCount: 1\n";
const TEMPLATE = `apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
data:
  url: {{ required "x is required" .Values.url | quote }}
`;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-helm-folder-mode-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, file, content) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function writeChart(dir, { chart = CHART, values = VALUES, template = TEMPLATE } = {}) {
  writeFile(dir, CHART_FILE, chart);
  writeFile(dir, VALUES_FILE, values);
  writeFile(dir, TEMPLATE_FILE, template);
}

function folderPair(t) {
  const dir = tempDir(t);
  const base = path.join(dir, "base");
  const head = path.join(dir, "head");
  fs.mkdirSync(base);
  fs.mkdirSync(head);
  return { base, head };
}

function check(args, cwd) {
  const result = spawnSync(process.execPath, [CLI, "check", ...args, "--json"], {
    cwd,
    encoding: "utf8"
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.notEqual(result.stdout.trim(), "", result.stderr);
  const { findings } = JSON.parse(result.stdout);
  return { status: result.status, findings };
}

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function commit(dir, message) {
  git(dir, "add", "--all");
  git(dir, "-c", "user.name=Test User", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=./no-test-hooks", "commit", "-m", message);
}

function assertChartFinding(findings, file) {
  const matches = findings.filter(({ source }) => source?.file === file);
  assert.equal(matches.length, 1, `expected one finding for ${file}; got ${JSON.stringify(findings)}`);
  const [finding] = matches;
  assert.equal(
    finding.detail,
    `Helm chart ${CHART_DIR} was not rendered (two-folder mode does not render Helm charts; render it in CI and scan the output)`
  );
  assert.match(finding.message, /not rendered/);
  return finding;
}

function assertValuesEdit(t, values) {
  const { base, head } = folderPair(t);
  writeChart(base);
  writeChart(head, { values });
  const { status, findings } = check([base, head]);
  const { level } = assertChartFinding(findings, VALUES_FILE);
  assert.equal(status, ["soft", "hard"].includes(level) ? 2 : 0);
}

test("removing a required Helm value reports the values file", (t) => {
  assertValuesEdit(t, VALUES_WITHOUT_URL);
});

test("a harmless Helm values edit reports the values file", (t) => {
  assertValuesEdit(t, "replicaCount: 2\nurl: https://example.invalid\n");
});

test("a chart version bump reports Chart.yaml", (t) => {
  const { base, head } = folderPair(t);
  writeChart(base);
  writeChart(head, { chart: CHART.replace("0.1.0", "0.1.1") });
  const { findings } = check([base, head]);
  assertChartFinding(findings, CHART_FILE);
});

test("template edit retains the existing template finding", (t) => {
  const { base, head } = folderPair(t);
  writeChart(base);
  writeChart(head, { template: TEMPLATE.replace("name: app-config", "name: app-config-edited") });
  const { findings } = check([base, head]);
  assert.deepEqual(
    findings.map(({ source, ruleId, level }) => ({ file: source?.file, ruleId, level })),
    [{ file: TEMPLATE_FILE, ruleId: "changed-file-not-checked", level: "soft" }]
  );
});

test("an identical chart yields no findings and exits zero", (t) => {
  const { base, head } = folderPair(t);
  writeChart(base);
  writeChart(head);
  assert.deepEqual(check([base, head]), { status: 0, findings: [] });
});

test("editing values.yaml outside a chart yields no findings", (t) => {
  const { base, head } = folderPair(t);
  writeFile(base, "config/values.yaml", "replicaCount: 1\n");
  writeFile(head, "config/values.yaml", "replicaCount: 2\n");
  const { findings } = check([base, head]);
  assert.deepEqual(findings, []);
});

test("a newly added chart reports its values file", (t) => {
  const { base, head } = folderPair(t);
  writeChart(head);
  const { findings } = check([base, head]);
  assertChartFinding(findings, VALUES_FILE);
});

test("git mode retains the existing result when chart values stop rendering", (t) => {
  const helm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" });
  if (helm.error?.code === "ENOENT") {
    t.skip("helm not installed");
    return;
  }
  assert.ifError(helm.error);
  assert.equal(helm.status, 0, helm.stderr || helm.stdout);
  const repo = tempDir(t);
  git(repo, "init");
  writeChart(repo);
  commit(repo, "base");
  writeFile(repo, VALUES_FILE, VALUES_WITHOUT_URL);
  commit(repo, "head");

  const { status, findings } = check([repo, "--changed-from", "HEAD~1"], repo);
  assert.deepEqual(findings.map(({ ruleId }) => ruleId), ["changed-file-not-checked"]);
  assert.equal(status, 2);
});
