import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { evaluateRules, formatMarkdownReport, loadRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { extractFactsWithCache, findTouchedCharts, isCodeMigrationCandidate } from "../tools/changed.mjs";
import { computeBlobSha, FactsCache } from "../tools/facts-cache.mjs";
import { discoverFiles } from "../tools/scan.mjs";

function findingList(findings) {
  return findings.map(f => [f.ruleId, f.level, f.source?.file])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function facts(files) {
  return extractFacts(Object.entries(files).map(([path, content]) => ({ path, content })));
}

function compare(base, head, rules = RECOMMENDED_RULES) {
  return evaluateRules(rules, diffFacts(base, head), base, head).findings;
}

const composeFile = "compose.yaml";
const compose = (body, image = "postgres:16") => `services:\n  db:\n    image: ${image}\n${body}\n`;
const publicPort = [["no-all-interfaces-port-binding", "soft", composeFile]];
const socketMount = [["no-docker-socket-mount", "hard", composeFile]];

// 1. Compose examples modeled on Postgres, Pi-hole and Portainer deployments.
for (const [name, spec, expectedPort, expectedFindings] of [
  ["long public port", "target: 5432\n        published: 5432", ["5432", null, "5432", "tcp", true, true], publicPort],
  ["long loopback port", "target: 5432\n        published: 5432\n        host_ip: 127.0.0.1", ["5432", "127.0.0.1", "5432", "tcp", true, false], []],
  ["long target-only port", "target: 5432", [null, null, "5432", "tcp", false, false], []],
  ["short public port", '"5432:5432"', ["5432", null, "5432", "tcp", true, true], publicPort],
  ["short public range", '"8000-8010:8000-8010"', ["8000-8010", null, "8000-8010", "tcp", true, true], publicPort],
  ["loopback with a published-port default", '"127.0.0.1:${PORT:-5432}:5432"', ["5432", "127.0.0.1", "5432", "tcp", true, false], []],
  ["loopback host-IP default", '"${BIND_IP:-127.0.0.1}:80:80"', ["80", "127.0.0.1", "80", "tcp", true, false], []],
  ["unresolved UDP published port", '"${PORT}:80/udp"', ["${PORT}", null, "80", "udp", true, true], publicPort],
  ["bare variable as published port", "$PORT:80", ["$PORT", null, "80", "tcp", true, true], publicPort],
  ["unquoted container port", "5432", [null, null, "5432", "tcp", false, false], []]
]) {
  test(`Compose ${name}`, () => {
    const head = facts({ [composeFile]: compose(`    ports:\n      - ${spec}`) });
    assert.deepEqual(head.parseErrors, []);
    assert.deepEqual(findingList(compare(facts({}), head)), expectedFindings);
    const service = head.entities.find(entity => entity.id === "service:db");
    const ports = service.attrs.ports.map(({ host, hostIp, container, protocol, published, bindAll }) =>
      [host, hostIp, container, protocol, published, bindAll]);
    assert.deepEqual(ports, [expectedPort]);
  });
}

for (const [name, mount, hostMounts, expected] of [
  ["named volume", "pgdata:/data", [], []],
  ["home bind mount", "~/data:/data", ["~/data"], []],
  ["read-only relative bind mount", "./x:/y:ro", ["./x"], []],
  ["Windows bind mount", "C:\\data:/data", ["C:\\data"], []],
  ["read-only Docker socket", "/var/run/docker.sock:/var/run/docker.sock:ro", ["/var/run/docker.sock"], socketMount],
  ["Docker socket target with Windows source", "C:\\data:/var/run/docker.sock:ro", ["C:\\data"], socketMount]
]) {
  test(`Compose ${name}`, () => {
    const document = compose(`    volumes:\n      - '${mount}'`) + "volumes:\n  pgdata: {}\n";
    const head = facts({ [composeFile]: document });
    assert.deepEqual(findingList(compare(facts({}), head)), expected);
    assert.deepEqual(head.entities.find(e => e.id === "service:db").attrs.hostMounts, hostMounts);
  });
}

test("Compose escaped dollar signs in a synthetic password retain the environment name", () => {
  const head = facts({ [composeFile]: compose('    environment:\n      POSTGRES_PASSWORD: "synthetic$$example"') });
  assert.deepEqual(findingList(compare(facts({}), head)), []);
  assert.deepEqual(head.entities.find(e => e.id === "service:db").attrs.envNames, ["POSTGRES_PASSWORD"]);
  assert.equal(JSON.stringify(head).includes("synthetic"), false);
});

test("Compose network_mode service:db is not host networking", () => {
  const document = compose("") + '  backup:\n    image: alpine:3\n    network_mode: "service:db"\n';
  assert.deepEqual(findingList(compare(facts({}), facts({ [composeFile]: document }))), []);
});

test("Compose NET_ADMIN capability alone does not trigger the privileged rule", () => {
  const head = facts({ [composeFile]: compose("    cap_add: [NET_ADMIN]", "pihole/pihole") });
  assert.deepEqual(findingList(compare(facts({}), head)), []);
  assert.deepEqual(head.entities.find(e => e.id === "service:db").attrs.capAdd, ["NET_ADMIN"]);
});

test("Compose YAML merge anchor inherits a published port", () => {
  const document = 'x-dns: &dns\n  ports: ["53:53/udp"]\n' + compose("    <<: *dns", "pihole/pihole");
  assert.deepEqual(findingList(compare(facts({}), facts({ [composeFile]: document }))), publicPort);
});

// 2. Unchanged interpolation does not introduce any finding.
test("Identical Compose revisions with variables produce no finding", () => {
  const document = [
    "services:",
    "  db:",
    '    image: "postgres:${PG_TAG:-16}"',
    "    ports:",
    '      - "127.0.0.1:${PORT:-5432}:5432"',
    '      - "${BIND_IP:-127.0.0.1}:80:80"',
    '      - "${PORT}:80/udp"',
    "      - $ADMIN_PORT:8080",
    "    volumes:",
    '      - "${SOCKET:-/var/run/docker.sock}:/var/run/docker.sock:ro"',
    "    environment:",
    '      POSTGRES_PASSWORD: "${DB_PASSWORD:-synthetic$$example}"',
    '    privileged: "${PRIVILEGED:-true}"',
    "  maintenance:",
    "    image: alpine:3",
    '    network_mode: "${NETWORK_MODE:-host}"',
    ""
  ].join("\n");
  const base = facts({ [composeFile]: document });
  const head = facts({ [composeFile]: document });
  assert.deepEqual(base.parseErrors, []);
  assert.deepEqual(head.parseErrors, []);
  assert.deepEqual(findingList(compare(base, head)), []);
});

// 3. Independent files remain comparable across a parse failure.
function openapi(...routes) {
  return JSON.stringify({
    openapi: "3.0.3",
    security: [{ apiKey: [] }],
    paths: Object.fromEntries(routes.map(route => [route, { get: {} }]))
  });
}

const prismaModel = name => `model ${name} {\n  id Int @id\n}\n`;
const k8sService = (type = "ClusterIP") =>
  `apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  type: ${type}\n  ports:\n    - port: 80\n`;
const brokenSpec = "stack/openapi-broken.json";
const malformedSpec = '{"openapi":"3.0.3","paths":';
const neighbours = {
  "stack/openapi-orders.json": openapi("/orders"),
  "stack/schema.prisma": prismaModel("Account"),
  "stack/compose.yaml": compose('    privileged: true\n    ports: ["5432:5432"]'),
  "stack/service.yaml": k8sService("LoadBalancer")
};

function compareFolders(t, before, after) {
  const dir = temporaryDirectory(t);
  function folderFacts(side, files) {
    const rootDir = path.join(dir, side);
    for (const [file, content] of Object.entries(files)) writeFile(path.join(rootDir, file), content);
    return extractFacts(discoverFiles(rootDir).files, { rootDir });
  }
  return compare(folderFacts("base", before), folderFacts("head", after));
}

test("A broken head OpenAPI file leaves same-folder neighbours unchanged", t => {
  const findings = compareFolders(t, { ...neighbours, [brokenSpec]: openapi("/status") },
    { ...neighbours, [brokenSpec]: malformedSpec });
  assert.deepEqual(findingList(findings), [
    ["parse-error-head", "soft", brokenSpec]
  ]);
});

test("Repairing a base OpenAPI file emits no added or removed blockers for its neighbours", t => {
  const findings = compareFolders(t, { ...neighbours, [brokenSpec]: malformedSpec },
    { ...neighbours, [brokenSpec]: openapi("/status") });
  assert.deepEqual(findingList(findings), [["file-not-checked", "soft", brokenSpec]]);
});

test("Repairing a base OpenAPI file does not hide a real removal in its neighbour", t => {
  const findings = compareFolders(t, { ...neighbours, [brokenSpec]: malformedSpec },
    { ...neighbours, "stack/openapi-orders.json": openapi(), [brokenSpec]: openapi("/status") });
  assert.deepEqual(findingList(findings), [
    ["file-not-checked", "soft", brokenSpec],
    ["no-api-route-removed", "soft", "stack/openapi-orders.json"]
  ]);
});

test("Repairing a GraphQL file does not surface changes in otherwise unchanged SDL neighbours", t => {
  const changed = "graph/user.graphql";
  const schema = {
    "graph/query.graphql": "type Query { user: User }",
    "graph/scalars.graphql": "scalar DateTime"
  };
  const findings = compareFolders(t, { ...schema, [changed]: "type User {" },
    { ...schema, [changed]: "type User { id: ID!, createdAt: DateTime }" });
  assert.deepEqual(findingList(findings), [["file-not-checked", "soft", changed]]);
});

// 4. The changed-file loader represents a failed Git or disk read as an error on the file.
const migrationPath = "db/migrations/002_email.sql";
const migrationReadError = "Cannot read migration";
function migrations(emailMigration) {
  return extractFactsWithCache([
    { path: "db/migrations/001_create.sql", content: "CREATE TABLE users (id INT);" },
    { path: migrationPath, ...emailMigration },
    { path: "db/migrations/003_index.sql", content: "CREATE INDEX users_email_idx ON users (email);" }
  ]);
}

test("A SQL migration unreadable in base reports only the base coverage gap after repair", async () => {
  const base = await migrations({ error: migrationReadError });
  const head = await migrations({ content: "ALTER TABLE users ADD COLUMN email TEXT;" });
  const findings = compare(base, head);
  assert.deepEqual(findingList(findings), [["file-not-checked", "soft", migrationPath]]);
  assert.equal(findings[0].message,
    `The base version of '${migrationPath}' was not checked (${migrationReadError}), so removals cannot be detected.`);
});

test("A SQL migration unreadable in head reports the read failure without a false history rewrite", async () => {
  const base = await migrations({ content: "ALTER TABLE users ADD COLUMN email TEXT;" });
  const head = await migrations({ error: migrationReadError });
  assert.deepEqual(findingList(compare(base, head)), [
    ["parse-error-head", "soft", migrationPath]
  ]);
});

// 5. Synthetic Git snapshots keep the integration tests offline and independent of user Git configuration.
function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f3-regressions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Write Git fixture objects directly. No Git commands are needed to create history.
function gitFixture(t, before, after) {
  const dir = temporaryDirectory(t);
  const gitDir = path.join(dir, ".git");
  function object(type, value) {
    const data = Buffer.from(value);
    const raw = Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data]);
    const sha = createHash("sha1").update(raw).digest("hex");
    writeFile(path.join(gitDir, "objects", sha.slice(0, 2), sha.slice(2)), deflateSync(raw));
    return sha;
  }
  function tree(files) {
    const dirs = new Map();
    const entries = [];
    for (const [file, content] of Object.entries(files)) {
      const slash = file.indexOf("/");
      if (slash < 0) {
        entries.push([file, "100644", object("blob", content)]);
      } else {
        const name = file.slice(0, slash);
        if (!dirs.has(name)) dirs.set(name, {});
        dirs.get(name)[file.slice(slash + 1)] = content;
      }
    }
    for (const [name, children] of dirs) entries.push([name, "40000", tree(children)]);
    entries.sort(([a, aMode], [b, bMode]) => Buffer.compare(
      Buffer.from(aMode === "40000" ? `${a}/` : a),
      Buffer.from(bMode === "40000" ? `${b}/` : b)
    ));
    return object("tree", Buffer.concat(entries.flatMap(([name, mode, sha]) => [
      Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, "hex")
    ])));
  }
  function revision(files, parent = "") {
    const person = "Fixture <fixture@example.invalid> 1700000000 +0000";
    return object("commit", `tree ${tree(files)}\n${parent ? `parent ${parent}\n` : ""}` +
      `author ${person}\ncommitter ${person}\n\nFixture snapshot\n`);
  }
  const base = revision(before);
  const head = revision(after, base);
  writeFile(path.join(gitDir, "refs", "heads", "fixture"), `${head}\n`);
  writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/fixture\n");
  for (const [file, content] of Object.entries(after)) writeFile(path.join(dir, file), content);
  return { dir, base };
}

const cli = fileURLToPath(new URL("../tools/cli.mjs", import.meta.url));
function changedCheck(t, fixture, args = [], { json = true } = {}) {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(fixture.dir, ".git", "fixture-global-config"),
    GIT_TERMINAL_PROMPT: "0"
  };
  const options = { cwd: fixture.dir, env, encoding: "utf8", timeout: 30000 };
  if (!fs.existsSync(path.join(fixture.dir, ".git", "index"))) {
    // Match HEAD so the working-tree diff does not see every fixture file as deleted.
    const index = spawnSync("git", ["read-tree", "HEAD"], options);
    if (index.error?.code === "EPERM") {
      t.skip("not run: sandbox refuses child processes (spawn EPERM)");
      return null;
    }
    assert.ifError(index.error);
    assert.equal(index.status, 0, index.stderr);
  }
  const renderArgs = args.includes("--render-helm") ? [] : ["--render-helm", "off"];
  const result = spawnSync(process.execPath, [cli, "check", "--changed-from", fixture.base, fixture.dir,
    ...(json ? ["--json"] : []), ...renderArgs, ...args
  ], options);
  if (result.error?.code === "EPERM") {
    t.skip("not run: sandbox refuses child processes (spawn EPERM)");
    return null;
  }
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  if (!json) return result;
  assert.match(result.stdout, /^\s*\{/, result.stderr);
  const report = JSON.parse(result.stdout);
  return { status: result.status, findings: report.findings, stdout: result.stdout };
}

function withSha(files) {
  return Object.entries(files).map(([path, content]) => ({ path, content, sha: computeBlobSha(content) }));
}

const cacheBefore = {
  "deploy/compose.yaml": compose(""),
  "deploy/compose.dev.yaml": compose(""),
  "deploy/service.yaml": k8sService(),
  "src/schema.prisma": "model Account {\n  id Int @id\n  nickname String?\n}\n",
  "spec/openapi.json": openapi("/health", "/orders")
};
const cacheAfter = {
  "deploy/compose.yaml": compose('    ports: ["5432:5432"]'),
  "deploy/compose.dev.yaml": compose('    ports: ["5432:5432"]'),
  "deploy/service.yaml": k8sService("LoadBalancer"),
  "src/schema.prisma": prismaModel("Account"),
  "spec/openapi.json": openapi("/health")
};
const expectedCached = [
  ["no-all-interfaces-port-binding", "soft", "deploy/compose.yaml"],
  ["no-api-route-removed", "soft", "spec/openapi.json"],
  ["no-db-field-removed", "soft", "src/schema.prisma"],
  ["no-k8s-service-exposed", "soft", "deploy/service.yaml"]
];

test("Changed-file facts cache gives the same four findings cold, warm and disabled", async t => {
  const dir = path.join(temporaryDirectory(t), "cache");
  async function checkCache(cache) {
    const base = await extractFactsWithCache(withSha(cacheBefore), cache);
    const head = await extractFactsWithCache(withSha(cacheAfter), cache);
    assert.deepEqual(findingList(compare(base, head)), expectedCached);
  }
  await checkCache(null);
  await checkCache(new FactsCache(dir));

  const warm = new FactsCache(dir);
  const sha = computeBlobSha(cacheAfter["deploy/compose.yaml"]);
  const prod = warm.get(sha, "deploy/compose.yaml")?.entities[0];
  const dev = warm.get(sha, "deploy/compose.dev.yaml")?.entities[0];
  assert.deepEqual([prod?.id, prod?.attrs.environment, dev?.id, dev?.attrs.environment],
    ["service:db", undefined, "service:db@deploy/compose.dev.yaml", "dev"]);
  await checkCache(warm);
});

test("CLI --changed-from with no cache, cold cache and warm cache has the same exact findings", t => {
  const fixture = gitFixture(t, cacheBefore, cacheAfter);
  const cache = path.join(fixture.dir, ".fixture-cache");
  for (const args of [[], ["--cache-dir", cache], ["--cache-dir", cache]]) {
    const result = changedCheck(t, fixture, args);
    if (result === null) return;
    assert.deepEqual([result.status, findingList(result.findings)], [2, expectedCached], result.stdout);
  }
});

const originalCompose = "old/compose.yaml";
const renamedCompose = "new/compose.yaml";
const unchangedPublicCompose = cacheAfter["deploy/compose.yaml"];

test("CLI --changed-from reports no new public port for an unchanged Compose rename", t => {
  const fixture = gitFixture(t, { [originalCompose]: unchangedPublicCompose }, { [renamedCompose]: unchangedPublicCompose });
  const cache = path.join(fixture.dir, ".fixture-cache");
  for (const args of [[], ["--cache-dir", cache], ["--cache-dir", cache]]) {
    const result = changedCheck(t, fixture, args);
    if (result === null) return;
    assert.deepEqual([result.status, findingList(result.findings)], [0, []], result.stdout);
  }
});

test("Changed-file facts compare unchanged renamed Compose content at the new path", async t => {
  const cache = new FactsCache(path.join(temporaryDirectory(t), "cache"));
  const original = withSha({ [originalCompose]: unchangedPublicCompose });
  await extractFactsWithCache(original, cache);
  const renamed = withSha({ [renamedCompose]: unchangedPublicCompose });
  const base = await extractFactsWithCache(renamed, cache);
  const head = await extractFactsWithCache(renamed, cache);
  assert.deepEqual(base.sources.map(source => source.path), [renamedCompose]);
  assert.deepEqual(head.sources.map(source => source.path), [renamedCompose]);
  assert.deepEqual(findingList(compare(base, head)), []);
});

// 6. Helm chart discovery can be checked without invoking either Git or Helm.
const chartDir = "charts/web";
const chartPath = `${chartDir}/Chart.yaml`;
const chartTemplate = `${chartDir}/templates/service.yaml`;
const chartValues = `${chartDir}/values.yaml`;
const chartYaml = "apiVersion: v2\nname: web\nversion: 0.1.0\n";
const chartWithMissingDependency = chartYaml +
  "dependencies:\n  - name: absent\n    version: 0.1.0\n    repository: file://../absent\n";
const invalidChartYaml = "apiVersion: v2\nname: web\ndependencies: [\n";

for (const [label, before, after, expected] of [
  ["missing file dependency", { [chartPath]: chartWithMissingDependency }, { [chartPath]: chartWithMissingDependency }, { atBase: true, atHead: true }],
  ["malformed head Chart.yaml", { [chartPath]: chartYaml }, { [chartPath]: invalidChartYaml }, { atBase: true, atHead: true }],
  ["added chart", {}, { [chartPath]: chartYaml }, { atBase: false, atHead: true }],
  ["deleted chart", { [chartPath]: chartYaml }, {}, { atBase: true, atHead: false }]
]) {
  test(`Helm discovery identifies only the ${label}`, async () => {
    const chartTrees = {
      base: async () => new Set(Object.keys(before)),
      head: async () => new Set(Object.keys(after)),
      readBlobs: async queries => new Map(queries.map(query => {
        const content = query === `base:${chartPath}` ? before[chartPath] : after[chartPath];
        return [query, { content }];
      }))
    };
    assert.deepEqual(await findTouchedCharts(".", "base", [chartPath], "head", chartTrees),
      [{ dir: chartDir, ...expected }]);
  });
}

function helmStub(fixture) {
  const script = path.join(fixture.dir, ".git", "helm-fixture.mjs");
  const log = path.join(fixture.dir, ".git", "helm-fixture.log");
  writeFile(script, `
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const YAML = createRequire(${JSON.stringify(cli)})("yaml");
const [command, , chartDir] = process.argv.slice(2);
if (command === "version") {
  console.log("v3.0.0-fixture");
  process.exit(0);
}
if (command !== "template") process.exit(2);
let chart;
try {
  chart = YAML.parse(fs.readFileSync(path.join(chartDir, "Chart.yaml"), "utf8"));
} catch {
  console.error("invalid Chart.yaml");
  process.exit(1);
}
if (chart.dependencies?.length) {
  console.error("missing chart dependency was passed to Helm");
  process.exit(1);
}
const template = fs.readFileSync(path.join(chartDir, "templates/service.yaml"), "utf8");
fs.appendFileSync(${JSON.stringify(log)}, chart.version + "\\n");
console.log("---\\n# Source: web/templates/service.yaml\\n" + template);
`);
  return { args: ["--render-helm", "on", "--helm-bin", script], log };
}

test("CLI Helm renders without a missing local file dependency and lists one actionable advisory", t => {
  const before = { [chartPath]: chartYaml, [chartTemplate]: k8sService() };
  const fixture = gitFixture(t, before, { ...before, [chartPath]: chartWithMissingDependency });
  const stub = helmStub(fixture);
  const result = changedCheck(t, fixture, stub.args);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)],
    [0, [["file-not-checked", "advisory", chartDir]]], result.stdout);
  assert.equal(result.findings[0].message,
    "Helm chart charts/web: dependencies not vendored, rendered without them: absent (file://../absent); vendor them in charts/ to check them");
});

test("CLI Helm reports a malformed Chart.yaml as a blocking unchecked file", t => {
  const before = { [chartPath]: chartYaml, [chartTemplate]: k8sService() };
  const fixture = gitFixture(t, before, { ...before, [chartPath]: invalidChartYaml });
  const result = changedCheck(t, fixture, helmStub(fixture).args);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)],
    [2, [["changed-file-not-checked", "soft", chartPath]]], result.stdout);
  assert.equal(result.findings[0].message,
    "Candidate architecture file 'charts/web/Chart.yaml' was not checked: Helm chart charts/web was not rendered (Helm template: helm template failed (invalid Chart.yaml); render it in CI and scan the output); a change to Chart.yaml can change every manifest");
});

test("CLI Helm renders an added chart only in head and checks its exposed Service", t => {
  const fixture = gitFixture(t, {}, { [chartPath]: chartYaml, [chartTemplate]: k8sService("LoadBalancer") });
  const stub = helmStub(fixture);
  const result = changedCheck(t, fixture, stub.args);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)],
    [2, [["no-k8s-service-exposed", "soft", chartTemplate]]], result.stdout);
  assert.equal(fs.readFileSync(stub.log, "utf8"), "0.1.0\n");
});

test("CLI Helm renders a deleted chart only in base without inventing an exposure", t => {
  const fixture = gitFixture(t, { [chartPath]: chartYaml, [chartTemplate]: k8sService("LoadBalancer") }, {});
  const stub = helmStub(fixture);
  const result = changedCheck(t, fixture, stub.args);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)], [0, []], result.stdout);
  assert.equal(fs.readFileSync(stub.log, "utf8"), "0.1.0\n");
});

test("CLI Helm off blocks an unchecked values edit without needing a Helm executable", t => {
  const before = { [chartPath]: chartYaml, [chartValues]: "replicas: 1\n" };
  const fixture = gitFixture(t, before, { ...before, [chartValues]: "replicas: 2\n" });
  const bin = path.join(fixture.dir, ".git", "no-helm-binary");
  const result = changedCheck(t, fixture, ["--render-helm", "off", "--helm-bin", bin]);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)],
    [2, [["changed-file-not-checked", "soft", chartValues]]], result.stdout);
  assert.equal(result.findings[0].message,
    "Candidate architecture file 'charts/web/values.yaml' was not checked: Helm chart charts/web was not rendered (helm not found or --render-helm off); a change to values.yaml can change every manifest");
});

// 7. Changed-file notices are advisory, capped, and controlled by the base policy.
const codeMigration = "db/migrations/20240101000000_add_users.rb";
const movedMigration = "db/migrations/20240101000000_create_users.rb";
const migrationCode = "class AddUsers < ActiveRecord::Migration\nend\n";
const migrationReason = "migration written in code is not read; only .sql migrations are checked, so move this change into a .sql migration or check it another way";
const noticeMessage = file => `Candidate architecture file '${file}' was not checked: ${migrationReason}`;
const noticeRows = findings => findings.map(f => [f.ruleId, f.level, f.source.file, f.message]);

test("Code migration candidate discovery recognizes the original and renamed paths", () => {
  assert.deepEqual([codeMigration, movedMigration].map(isCodeMigrationCandidate), [true, true]);
});

for (const [label, after, file] of [
  ["renamed", { [movedMigration]: migrationCode }, movedMigration]
]) {
  test(`CLI a ${label} code migration gets one advisory naming the affected path`, t => {
    const fixture = gitFixture(t, { [codeMigration]: migrationCode }, after);
    const result = changedCheck(t, fixture, ["--render-helm", "off"]);
    if (result === null) return;
    assert.deepEqual([result.status, noticeRows(result.findings)],
      [0, [["file-not-checked", "advisory", file, noticeMessage(file)]]], result.stdout);
  });
}

test("Helm discovery associates changed values with a chart added in the same change", async () => {
  const chartTrees = {
    base: async () => new Set(),
    head: async () => new Set([chartPath, chartValues]),
    readBlobs: async () => new Map([[`head:${chartPath}`, { content: chartYaml }]])
  };
  assert.deepEqual(await findTouchedCharts(".", "base", [chartValues], "head", chartTrees),
    [{ dir: chartDir, atBase: false, atHead: true }]);
});

test("CLI values next to an added chart get no out-of-repository values notice", t => {
  const after = { [chartPath]: chartYaml, [chartValues]: "replicas: 1\n", [chartTemplate]: k8sService() };
  const fixture = gitFixture(t, {}, after);
  const result = changedCheck(t, fixture, helmStub(fixture).args);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)], [0, []], result.stdout);
});

const migrationPaths = Array.from({ length: 25 }, (_, i) =>
  `db/migrations/${String(i + 1).padStart(3, "0")}_change.rb`);
const summaryMessage = "5 more changed files were not checked; only the first 20 are listed";
const expectedNotices = migrationPaths.slice(0, 20)
  .map(file => ["file-not-checked", "advisory", file, noticeMessage(file)]);
expectedNotices.push(["file-not-checked", "advisory", "(other changed files)", summaryMessage]);

function compareNotices(paths, rules = RECOMMENDED_RULES) {
  const base = facts({});
  const head = facts({});
  head.skipped.push(...paths.map(path => ({ path, reason: migrationReason, noticeOnly: true })));
  return compare(base, head, rules);
}

test("Rules report exactly 20 of 25 notices plus one summary", () => {
  assert.deepEqual(noticeRows(compareNotices(migrationPaths.slice().reverse())), expectedNotices);
});

test("Markdown prints one summary line for the five capped notices", () => {
  const markdown = formatMarkdownReport(compareNotices(migrationPaths));
  const summaryLines = markdown.split(/\r?\n/).filter(line => line.includes(summaryMessage));
  assert.equal(summaryLines.length, 1, markdown);
});

test("CLI 25 unread code migrations give 20 advisories and one summary line", t => {
  const fixture = gitFixture(t, {}, Object.fromEntries(migrationPaths.map(file => [file, migrationCode])));
  const args = ["--render-helm", "off"];
  const result = changedCheck(t, fixture, args);
  if (result === null) return;
  assert.deepEqual([result.status, noticeRows(result.findings)], [0, expectedNotices], result.stdout);
  const markdown = changedCheck(t, fixture, args, { json: false });
  if (markdown === null) return;
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.equal(markdown.stdout.split(/\r?\n/).filter(line => line.includes(summaryMessage)).length, 1);
});

const noticePolicy = "version: 1\nextends: archtour:recommended\nrules:\n  - id: file-not-checked\n    level: off\n";
const rulesPath = ".archtour/rules.yml";

test("Rules from a base policy with file-not-checked off suppress notices", t => {
  const file = path.join(temporaryDirectory(t), "base", rulesPath);
  writeFile(file, noticePolicy);
  const { rules } = loadRules(file);
  assert.deepEqual(noticeRows(compareNotices(migrationPaths, rules)), []);
});

test("CLI honors file-not-checked off in the base policy", t => {
  const fixture = gitFixture(t, { [rulesPath]: noticePolicy },
    { [rulesPath]: noticePolicy.replace("level: off", "level: advisory"), [codeMigration]: migrationCode });
  const result = changedCheck(t, fixture, ["--render-helm", "off"]);
  if (result === null) return;
  assert.deepEqual([result.status, findingList(result.findings)], [0, []], result.stdout);
});
