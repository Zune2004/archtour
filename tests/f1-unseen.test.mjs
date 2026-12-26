import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CLI = path.resolve("tools/cli.mjs");
const HELM_OK = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;
const SKIP_HELM = HELM_OK ? false : "helm not installed";

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function gitInitRepo(dir) {
  git(dir, "init");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "commit.gpgSign", "false");
  git(dir, "config", "core.autocrlf", "false");
}

function writeFiles(dir, files) {
  for (const file of files) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
}

function commitAll(dir, message) {
  git(dir, "add", "-A");
  git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

function runCheck(repoDir, baseRef, extraArgs = [], opts = {}) {
  const res = spawnSync(
    process.execPath,
    [CLI, "check", "--changed-from", baseRef, repoDir, "--json", ...extraArgs],
    {
      cwd: repoDir,
      encoding: "utf8",
      timeout: opts.timeout || 120000,
      env: opts.env ? { ...process.env, ...opts.env } : process.env
    }
  );
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    // assertions below report stdout/stderr
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: parsed, error: res.error };
}

function findingList(findings = []) {
  return findings
    .map(f => [f.ruleId, f.event?.entityId ?? "", f.source?.file ?? ""])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function blockingFindings(findings = []) {
  return findings
    .filter(f => f.level === "hard" || f.level === "soft")
    .map(f => [f.ruleId, f.event?.entityId ?? "", f.source?.file ?? ""])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function makeRepo(baseFiles, headFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-"));
  gitInitRepo(dir);
  writeFiles(dir, [{ path: "README.md", content: "# repo\n" }, ...baseFiles]);
  const base = commitAll(dir, "base");
  writeFiles(dir, headFiles);
  commitAll(dir, "head");
  return { dir, base };
}

// ---------------------------------------------------------------- A. cache

const composeWithPorts = (image, ports) => `services:
  a:
    image: ${image}
${ports ? "    ports:\n      - '8080:80'\n" : ""}  b:
    image: ${image}
${ports ? "    ports:\n      - '8443:443'\n" : ""}`;

test("A1: identical dev and prod compose files give the same two port findings with and without --cache-dir", () => {
  const baseContent = composeWithPorts("node:20", false);
  const headContent = composeWithPorts("node:20", true);
  const { dir, base } = makeRepo(
    [{ path: "docker-compose.dev.yml", content: baseContent }],
    [
      { path: "docker-compose.dev.yml", content: headContent },
      { path: "docker-compose.yml", content: headContent }
    ]
  );
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-cache-"));
  try {
    const withoutCache = runCheck(dir, base);
    const withCache = runCheck(dir, base, ["--cache-dir", cacheDir]);
    const expected = [
      ["no-all-interfaces-port-binding", "service:a", "docker-compose.yml"],
      ["no-all-interfaces-port-binding", "service:b", "docker-compose.yml"]
    ];
    assert.equal(withoutCache.status, 2, withoutCache.stderr || withoutCache.stdout);
    assert.equal(withCache.status, 2, withCache.stderr || withCache.stdout);
    assert.deepEqual(blockingFindings(withoutCache.json.findings), expected);
    assert.deepEqual(blockingFindings(withCache.json.findings), expected);
    assert.deepEqual(findingList(withCache.json.findings), findingList(withoutCache.json.findings));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("A2: two identical unreadable files are both reported with --cache-dir", () => {
  const unreadable = "apiVersion: v1\n\u0000kind: ConfigMap\n";
  const { dir, base } = makeRepo(
    [],
    [
      { path: "a/manifest.yaml", content: unreadable },
      { path: "b/manifest.yaml", content: unreadable }
    ]
  );
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-cache-"));
  try {
    const run = runCheck(dir, base, ["--cache-dir", cacheDir]);
    assert.equal(run.status, 2, run.stderr || run.stdout);
    assert.deepEqual(blockingFindings(run.json.findings), [
      ["changed-file-not-checked", "file:a/manifest.yaml", "a/manifest.yaml"],
      ["changed-file-not-checked", "file:b/manifest.yaml", "b/manifest.yaml"]
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("A3: a second run with the same cache folder gives the same result and uses the cache files", () => {
  const baseContent = composeWithPorts("node:20", false);
  const headContent = composeWithPorts("node:20", true);
  const { dir, base } = makeRepo(
    [{ path: "docker-compose.dev.yml", content: baseContent }],
    [
      { path: "docker-compose.dev.yml", content: headContent },
      { path: "docker-compose.yml", content: headContent }
    ]
  );
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-cache-"));
  try {
    const first = runCheck(dir, base, ["--cache-dir", cacheDir]);
    const expected = [
      ["no-all-interfaces-port-binding", "service:a", "docker-compose.yml"],
      ["no-all-interfaces-port-binding", "service:b", "docker-compose.yml"]
    ];
    assert.equal(first.status, 2, first.stderr || first.stdout);
    assert.deepEqual(blockingFindings(first.json.findings), expected);

    const cacheFiles = fs.readdirSync(cacheDir).filter(f => f.endsWith(".json"));
    assert.ok(cacheFiles.length > 0, "the first run must write cache files");
    const oldTime = new Date(1700000000000);
    for (const f of cacheFiles) fs.utimesSync(path.join(cacheDir, f), oldTime, oldTime);

    const second = runCheck(dir, base, ["--cache-dir", cacheDir]);
    assert.equal(second.status, 2, second.stderr || second.stdout);
    assert.deepEqual(findingList(second.json.findings), findingList(first.json.findings));
    for (const f of cacheFiles) {
      const stat = fs.statSync(path.join(cacheDir, f));
      assert.equal(stat.mtimeMs, oldTime.getTime(), `${f} must be read from the cache, not rewritten`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------- B. Helm dependencies

function writeChartFile(dir, chartDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, ...chartDir.split("/"), ...rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

const COMMON_CHART = `apiVersion: v2
name: common
version: 0.1.0
type: library
`;

const API_CHART = `apiVersion: v2
name: api
version: 0.1.0
dependencies:
  - name: common
    version: 0.1.0
    repository: file://../common
`;

const commonHelper = (privileged) => `{{- define "common.deploy" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: nginx:1.27
          securityContext:
            privileged: ${privileged}
{{- end -}}
`;

test("B1: a library chart change renders a chart that depends on it through file://../common", { skip: SKIP_HELM }, () => {
  const { dir, base } = makeRepo(
    [
      { path: "charts/common/Chart.yaml", content: COMMON_CHART },
      { path: "charts/common/templates/_deploy.tpl", content: commonHelper(false) },
      { path: "charts/api/Chart.yaml", content: API_CHART },
      { path: "charts/api/templates/deploy.yaml", content: '{{ include "common.deploy" . }}\n' }
    ],
    [{ path: "charts/common/templates/_deploy.tpl", content: commonHelper(true) }]
  );
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 1, run.stderr || run.stdout);
    assert.deepEqual(blockingFindings(run.json.findings), [
      ["no-k8s-privileged-containers", "Deployment/default/web/web", "charts/api/templates/deploy.yaml"]
    ]);
    const off = runCheck(dir, base, ["--render-helm", "off"]);
    assert.ok(off.json.findings.some(f => f.ruleId === "changed-file-not-checked" && f.source.file === "charts/common/templates/_deploy.tpl"),
      "with rendering off the helper is reported as not checked");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("B2: dependency propagation is transitive (a -> b -> common)", () => {
  const bChart = `apiVersion: v2
name: b
version: 0.1.0
type: library
dependencies:
  - name: common
    version: 0.1.0
    repository: file://../common
`;
  const aChart = `apiVersion: v2
name: a
version: 0.1.0
dependencies:
  - name: b
    version: 0.1.0
    repository: file://../b
`;
  const { dir, base } = makeRepo(
    [
      { path: "charts/common/Chart.yaml", content: COMMON_CHART },
      { path: "charts/common/values.yaml", content: "x: 1\n" },
      { path: "charts/b/Chart.yaml", content: bChart },
      { path: "charts/a/Chart.yaml", content: aChart }
    ],
    [{ path: "charts/common/values.yaml", content: "x: 2\n" }]
  );
  const { stubDir, stub } = writeHelmStub();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-helm-log-"));
  const logFile = path.join(workDir, "rendered.log");
  try {
    const run = runCheck(dir, base, ["--render-helm", "on", "--helm-bin", stub], {
      timeout: 30000,
      env: { ARCHTOUR_TEST_HELM_LOG: logFile }
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rendered = [...new Set(fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean))].sort();
    assert.deepEqual(rendered, ["a", "b", "common"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(stubDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function writeHelmStub() {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-helm-stub-"));
  const stub = path.join(stubDir, "stub-helm.mjs");
  fs.writeFileSync(stub, `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "version") {
  console.log("v0.0.0-stub");
  process.exit(0);
}
const chartDir = args[2];
let name = "";
try {
  const text = fs.readFileSync(path.join(chartDir, "Chart.yaml"), "utf8");
  const match = /^name:\\s*(.+)$/m.exec(text);
  if (match) name = match[1].trim();
} catch {}
if (name && process.env.ARCHTOUR_TEST_HELM_LOG) {
  fs.appendFileSync(process.env.ARCHTOUR_TEST_HELM_LOG, name + "\\n");
}
console.log("---");
console.log("# Source: x/templates/config.yaml");
console.log("apiVersion: v1");
console.log("kind: ConfigMap");
console.log("metadata:");
console.log("  name: config");
console.log("data:");
console.log("  ok: \\"true\\"");
`);
  return { stubDir, stub };
}

test("B3: a dependency cycle ends and both charts are rendered once", () => {
  const aChart = `apiVersion: v2
name: a
version: 0.1.0
dependencies:
  - name: b
    version: 0.1.0
    repository: file://../b
`;
  const bChart = `apiVersion: v2
name: b
version: 0.1.0
dependencies:
  - name: a
    version: 0.1.0
    repository: file://../a
`;
  const { dir, base } = makeRepo(
    [
      { path: "charts/a/Chart.yaml", content: aChart },
      { path: "charts/a/values.yaml", content: "x: 1\n" },
      { path: "charts/b/Chart.yaml", content: bChart },
      { path: "charts/b/values.yaml", content: "x: 1\n" }
    ],
    [{ path: "charts/a/values.yaml", content: "x: 2\n" }]
  );
  const { stubDir, stub } = writeHelmStub();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-helm-log-"));
  const logFile = path.join(workDir, "rendered.log");
  try {
    const run = runCheck(dir, base, ["--render-helm", "on", "--helm-bin", stub], {
      timeout: 30000,
      env: { ARCHTOUR_TEST_HELM_LOG: logFile }
    });
    assert.equal(run.error, undefined, "the check must not hang on a dependency cycle");
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rendered = fs.existsSync(logFile)
      ? [...new Set(fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean))].sort()
      : [];
    assert.deepEqual(rendered, ["a", "b"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(stubDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("B4: a file:// dependency that leaves the repo is ignored and an unrelated chart is not rendered", () => {
  const escapingChart = `apiVersion: v2
name: escaping
version: 0.1.0
dependencies:
  - name: common
    version: 0.1.0
    repository: file://../../../charts/common
`;
  const goodChart = `apiVersion: v2
name: good
version: 0.1.0
dependencies:
  - name: common
    version: 0.1.0
    repository: file://../common/./
`;
  const unrelatedChart = `apiVersion: v2
name: unrelated
version: 0.1.0
`;
  const { dir, base } = makeRepo(
    [
      { path: "charts/common/Chart.yaml", content: COMMON_CHART },
      { path: "charts/common/values.yaml", content: "x: 1\n" },
      { path: "charts/good/Chart.yaml", content: goodChart },
      { path: "charts/escaping/Chart.yaml", content: escapingChart },
      { path: "charts/unrelated/Chart.yaml", content: unrelatedChart }
    ],
    [{ path: "charts/common/values.yaml", content: "x: 2\n" }]
  );
  const { stubDir, stub } = writeHelmStub();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-helm-log-"));
  const logFile = path.join(workDir, "rendered.log");
  try {
    const run = runCheck(dir, base, ["--render-helm", "on", "--helm-bin", stub], {
      timeout: 30000,
      env: { ARCHTOUR_TEST_HELM_LOG: logFile }
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rendered = [...new Set(fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean))].sort();
    assert.deepEqual(rendered, ["common", "good"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(stubDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("B5: an unrelated chart is not rendered when another chart changes", () => {
  const changedChart = "apiVersion: v2\nname: changed\nversion: 0.1.0\n";
  const unrelatedChart = "apiVersion: v2\nname: unrelated\nversion: 0.1.0\n";
  const { dir, base } = makeRepo(
    [
      { path: "charts/changed/Chart.yaml", content: changedChart },
      { path: "charts/changed/values.yaml", content: "x: 1\n" },
      { path: "charts/unrelated/Chart.yaml", content: unrelatedChart }
    ],
    [{ path: "charts/changed/values.yaml", content: "x: 2\n" }]
  );
  const { stubDir, stub } = writeHelmStub();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-helm-log-"));
  const logFile = path.join(workDir, "rendered.log");
  try {
    const run = runCheck(dir, base, ["--render-helm", "on", "--helm-bin", stub], {
      timeout: 30000,
      env: { ARCHTOUR_TEST_HELM_LOG: logFile }
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rendered = [...new Set(fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean))].sort();
    assert.deepEqual(rendered, ["changed"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(stubDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------- C. changed files that cannot be checked

test("C1: a Rails migration (.rb in db/migrate) gets one advisory file-not-checked", () => {
  const file = "db/migrate/20240101000000_add_users.rb";
  const { dir, base } = makeRepo([], [{ path: file, content: "class AddUsers < ActiveRecord::Migration\nend\n" }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), [["file-not-checked", `file:${file}`, file]]);
    const f = run.json.findings[0];
    assert.equal(f.level, "advisory");
    assert.match(f.message, /migration written in code is not read/);
    assert.match(f.message, /\.sql/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C1: a Knex migration (.ts in migrations) gets one advisory file-not-checked", () => {
  const file = "migrations/20240101_create_users.ts";
  const { dir, base } = makeRepo([], [{ path: file, content: "export async function up(knex) {}\n" }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), [["file-not-checked", `file:${file}`, file]]);
    const f = run.json.findings[0];
    assert.equal(f.level, "advisory");
    assert.match(f.message, /migration written in code is not read/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C2: a .sql file outside the known folders with DROP TABLE names --migration-dir", () => {
  const file = "db/changes/002.sql";
  const { dir, base } = makeRepo([], [{ path: file, content: "DROP TABLE users;\n" }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), [["file-not-checked", `file:${file}`, file]]);
    const f = run.json.findings[0];
    assert.equal(f.level, "advisory");
    assert.match(f.message, /--migration-dir/);
    assert.match(f.message, /DROP TABLE|DROP COLUMN|TRUNCATE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C3: values.yaml outside any chart folder gets one advisory file-not-checked", () => {
  const file = "deploy/prod/values.yaml";
  const { dir, base } = makeRepo([], [{ path: file, content: "replicaCount: 2\n" }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), [["file-not-checked", `file:${file}`, file]]);
    const f = run.json.findings[0];
    assert.equal(f.level, "advisory");
    assert.match(f.message, /values for a chart that is not in this repo are not rendered/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C3: a Flux HelmRelease whose inline Helm values change gets one advisory file-not-checked", () => {
  const file = "deploy/helmrelease.yaml";
  const doc = (tag) => `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  namespace: prod
spec:
  chart:
    spec:
      chart: web
  values:
    image:
      tag: "${tag}"
`;
  const { dir, base } = makeRepo([{ path: file, content: doc("1.0.0") }], [{ path: file, content: doc("2.0.0") }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), [["file-not-checked", `file:${file}`, file]]);
    const f = run.json.findings[0];
    assert.equal(f.level, "advisory");
    assert.match(f.message, /values for a chart that is not in this repo are not rendered/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C3: a HelmRelease with only a changed label gets no finding", () => {
  const file = "deploy/helmrelease.yaml";
  const doc = (label) => `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  labels:
    team: ${label}
spec:
  values:
    image:
      tag: "1.0.0"
`;
  const { dir, base } = makeRepo([{ path: file, content: doc("a") }], [{ path: file, content: doc("b") }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C3: an Argo CD Application whose inline Helm values change gets one advisory file-not-checked", () => {
  const file = "deploy/application.yaml";
  const doc = (tag) => `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: https://charts.example.com
    chart: web
    targetRevision: 1.0.0
    helm:
      values: |
        image:
          tag: "${tag}"
`;
  const { dir, base } = makeRepo([{ path: file, content: doc("1.0.0") }], [{ path: file, content: doc("2.0.0") }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), [["file-not-checked", `file:${file}`, file]]);
    const f = run.json.findings[0];
    assert.equal(f.level, "advisory");
    assert.match(f.message, /values for a chart that is not in this repo are not rendered/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("C: a .ts file outside a migrations folder gets no finding", () => {
  const file = "src/app.ts";
  const { dir, base } = makeRepo([], [{ path: file, content: "export const x = 1;\n" }]);
  try {
    const run = runCheck(dir, base);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(findingList(run.json.findings), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
