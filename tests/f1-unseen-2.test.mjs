import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import * as changed from "../tools/changed.mjs";
import { FactsCache, CACHE_VERSION, computeBlobSha } from "../tools/facts-cache.mjs";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { getMaxFileBytes } from "../tools/settings.mjs";

const FILE = "deploy/manifest.yaml";
const NOTICE_REASON = "inline Helm values changed: values for a chart that is not in this repo are not rendered; render the chart in CI and scan the output, or move the chart into this repo";

function helmRelease(tag, name = "web") {
  return `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: ${name}
spec:
  values:
    image:
      tag: "${tag}"
`;
}

function findings(baseContent, headContent, notice) {
  const base = extractFacts(baseContent ? [{ path: FILE, content: baseContent }] : []);
  const head = extractFacts([{ path: FILE, content: headContent }]);
  if (notice) head.skipped.push({ path: FILE, reason: NOTICE_REASON, noticeOnly: true });
  return evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head).findings;
}

function findingList(result) {
  return result.map(f => [f.ruleId, f.level, f.source.file]);
}

test("A: disk cache isolates identical blobs by normalized path and treats damaged and old entries as misses", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-unseen-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new FactsCache(dir);
  const content = "services:\n  app:\n    image: nginx\n";
  const sha = computeBlobSha(content);
  const paths = ["dev/docker-compose.dev.yml", "prod/docker-compose.yml"];
  const diskNames = paths.map(file => createHash("sha1").update(sha + "\0" + file).digest("hex") + ".json");
  const facts = paths.map(file => extractFacts([{ path: file, content }]));
  cache.set(sha, facts[0], paths[0].replace("/", "\\"));
  cache.set(sha, facts[1], paths[1]);

  assert.deepEqual(fs.readdirSync(dir).sort(), diskNames.slice().sort());
  const reopened = new FactsCache(dir);
  const dev = reopened.get(sha, paths[0]);
  const prod = reopened.get(sha, paths[1]);
  assert.deepEqual(dev.sources.map(source => source.path), ["dev/docker-compose.dev.yml"]);
  assert.deepEqual(dev.entities.map(entity => entity.id), ["service:app@dev/docker-compose.dev.yml"]);
  assert.deepEqual(prod.sources.map(source => source.path), ["prod/docker-compose.yml"]);
  assert.deepEqual(prod.entities.map(entity => entity.id), ["service:app"]);
  assert.equal(reopened.get(sha, "other/docker-compose.yml"), null);

  fs.writeFileSync(path.join(dir, diskNames[0]), "{");
  fs.writeFileSync(path.join(dir, diskNames[1]), JSON.stringify({ version: "old", facts: facts[1] }));
  assert.equal(new FactsCache(dir).get(sha, paths[0]), null);
  assert.equal(new FactsCache(dir).get(sha, paths[1]), null);
  fs.writeFileSync(path.join(dir, diskNames[1]), JSON.stringify({ version: CACHE_VERSION, entries: { [paths[1]]: facts[1] } }));
  assert.equal(new FactsCache(dir).get(sha, paths[1]), null);
  fs.writeFileSync(path.join(dir, diskNames[1]), JSON.stringify({ version: CACHE_VERSION, sha, facts: facts[1] }));
  assert.equal(new FactsCache(dir).get(sha, paths[1]), null);
});

test("B: 150 charts read their dependency metadata in one batch only when a chart is touched", async () => {
  const files = Array.from({ length: 150 }, (_, i) => `charts/chart-${i}/Chart.yaml`);
  const leaf = { content: "apiVersion: v2\nname: leaf\nversion: 1.0.0\n" };
  const parent = {
    content: "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: leaf\n    repository: file://../chart-0\n"
  };
  const reads = [];
  const listing = new Set(["README.md", ...files]);
  const chartTrees = {
    base: async () => listing,
    head: async () => listing,
    readBlobs: async queries => {
      reads.push(queries);
      return new Map(queries.map(query => [query, query.endsWith("/chart-1/Chart.yaml") ? parent : leaf]));
    }
  };
  assert.deepEqual(await changed.findTouchedCharts(".", "base", ["README.md"], "head", chartTrees), []);
  assert.deepEqual(reads, []);

  const start = performance.now();
  const touched = await changed.findTouchedCharts(".", "base", ["charts/chart-0/values.yaml"], "head", chartTrees);
  const elapsed = performance.now() - start;
  assert.deepEqual(touched, [
    { dir: "charts/chart-0", atBase: true, atHead: true, dependents: ["charts/chart-1"] },
    { dir: "charts/chart-1", atBase: true, atHead: true }
  ]);
  assert.deepEqual(reads, [files.map(file => `base:${file}`).concat(files.map(file => `head:${file}`))]);
  assert.ok(elapsed < 1000, `150-chart dependency discovery took ${elapsed.toFixed(1)} ms with in-memory Git data`);
});

test("D1: an over-cap HelmRelease keeps only its soft skip when an inline notice is present", () => {
  const head = helmRelease("new") + "# " + "x".repeat(getMaxFileBytes()) + "\n";
  assert.deepEqual(findingList(findings(helmRelease("old"), head, true)), [["changed-file-not-checked", "soft", FILE]]);
});

test("D2: a templated HelmRelease keeps only its soft skip when an inline notice is present", () => {
  const head = helmRelease("new") + "    replicas: {{ .Values.x }}\n";
  assert.deepEqual(findingList(findings(helmRelease("old"), head, true)), [["changed-file-not-checked", "soft", FILE]]);
});

const deployment = privileged => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      containers:
        - name: web
          image: nginx
          securityContext:
            privileged: ${privileged}
`;

test("D3: a HelmRelease notice leaves a same-file parse error at its original level", () => {
  const base = helmRelease("old") + "---\n" + deployment(false);
  const head = helmRelease("new") + "---\n" + deployment(false) + "  broken: [\n";
  assert.deepEqual(findingList(findings(base, head, true)), [["parse-error-head", "soft", FILE]]);
});

test("E: a privileged Deployment keeps its hard finding beside a changed HelmRelease", () => {
  const base = helmRelease("old") + "---\n" + deployment(false);
  const head = helmRelease("new") + "---\n" + deployment(true);
  assert.deepEqual(findingList(findings(base, head, true)), [["no-k8s-privileged-containers", "hard", FILE]]);
});

function application(source, multi) {
  return `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  ${multi ? "sources:\n    - repoURL: https://charts.example.com\n      chart: web\n      helm:" : "source:\n    repoURL: https://charts.example.com\n    chart: web\n    helm:"}
${source.split("\n").map(line => (multi ? "        " : "      ") + line).join("\n")}
${multi ? "    - repoURL: https://values.example.com\n      ref: values\n" : ""}`;
}

for (const [multi, key, helm] of [
  [true, "values", tag => `values: |\n  tag: ${tag}`],
  [true, "valuesObject", tag => `valuesObject:\n  tag: ${tag}`],
  [true, "parameters", tag => `parameters:\n  - name: tag\n    value: ${tag}`],
  [false, "parameters", tag => `parameters:\n  - name: tag\n    value: ${tag}`]
]) {
  test(`F: spec.${multi ? "sources" : "source"}.helm.${key} edits give one advisory`, () => {
    const base = application(helm("old"), multi);
    const head = application(helm("new"), multi);
    const result = findings(base, head, changed.inlineHelmValuesChanged(base, head));
    assert.deepEqual(findingList(result), [["file-not-checked", "advisory", FILE]]);
    assert.equal(result[0].message, `Candidate architecture file '${FILE}' was not checked: ${NOTICE_REASON}`);
  });
}

test("F: reordering two unchanged HelmRelease documents gives no findings", () => {
  const one = helmRelease("old", "web");
  const two = helmRelease("new", "jobs");
  const base = one + "---\n" + two;
  const head = two + "---\n" + one;
  assert.deepEqual(findingList(findings(base, head, changed.inlineHelmValuesChanged(base, head))), []);
});
