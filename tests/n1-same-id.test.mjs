import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { extractFactsWithCache } from "../tools/changed.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { extractFacts } from "../tools/facts.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules, getExitCode } from "../tools/rules.mjs";

const dev = "k8s/dev/web.yaml";
const prod = "k8s/prod/web.yaml";
const staging = "k8s/staging/web.yaml";
const qa = "k8s/qa/web.yaml";
const containerId = "Deployment/default/web/web";
const privilegeFinding = file => ["no-k8s-privileged-containers", containerId, file];

function deployment(image = "nginx:1", privileged = false) {
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      securityContext:
        runAsNonRoot: true
      containers:
        - name: web
          image: ${image}
          securityContext:
            privileged: ${privileged}
            allowPrivilegeEscalation: false
          resources:
            limits:
              cpu: 100m
              memory: 64Mi
`;
}

const manifest = (path, image, privileged) => ({ path, content: deployment(image, privileged) });
const safeOverlays = [manifest(dev), manifest(prod)];
const riskyDev = [manifest(dev, "nginx:1", true), manifest(prod, "nginx:2")];
const sameFile = (first, second) => ({
  path: dev,
  content: deployment("nginx:1", first) + "---\n" + deployment("nginx:1", second)
});

const extractPr = files => extractFactsWithCache(files.map(file => ({ ...file, fullPath: file.path })));
const blockingFindings = findings => findings
  .filter(f => f.level === "hard" || f.level === "soft")
  .map(f => [f.ruleId, f.event.entityId, f.source.file]);

async function check(extract, before, after, expected, exitCode, extraRules = []) {
  const base = await extract(before);
  const head = await extract(after);
  assert.deepEqual(base.parseErrors, []);
  assert.deepEqual(head.parseErrors, []);
  const diff = diffFacts(base, head);
  const { findings } = evaluateRules([...RECOMMENDED_RULES, ...extraRules], diff, base, head);
  assert.deepEqual(blockingFindings(findings), expected);
  assert.equal(getExitCode(findings), exitCode);
  return { diff, findings };
}

for (const [mode, extract] of [["folder", extractFacts], ["PR", extractPr]]) {
  test(`${mode}: dev privilege change survives prod image change`, async () => {
    await check(extract, safeOverlays, riskyDev, [privilegeFinding(dev)], 1);
  });

  test(`${mode}: prod privilege change survives dev image change`, async () => {
    await check(extract, safeOverlays, [manifest(dev, "nginx:2"), manifest(prod, "nginx:1", true)],
      [privilegeFinding(prod)], 1);
  });

  test(`${mode}: both privilege changes produce one finding with both sources`, async () => {
    const { diff, findings } = await check(extract, safeOverlays,
      [manifest(dev, "nginx:1", true), manifest(prod, "nginx:1", true)], [privilegeFinding(dev)], 1);
    assert.deepEqual(diff.events.filter(e => e.type === "k8s.privileged_enabled")
      .map(e => [e.entityId, e.source.file]), [[containerId, dev], [containerId, prod]]);
    assert.deepEqual(findings[0].sources.map(source => source.file), [dev, prod]);
  });

  test(`${mode}: image-only changes in both overlays pass`, async () => {
    await check(extract, safeOverlays, [manifest(dev, "nginx:2"), manifest(prod, "nginx:3")], [], 0);
  });

  test(`${mode}: existing dev privilege is paired with dev even when head is reordered`, async () => {
    await check(extract, [manifest(dev, "nginx:1", true), manifest(prod)],
      [manifest(prod, "nginx:2"), manifest(dev, "nginx:1", true)], [], 0);
  });

  test(`${mode}: unchanged privileged overlay can move while prod changes image`, async () => {
    await check(extract, [manifest(dev, "nginx:1", true), manifest(prod)],
      [manifest(prod, "nginx:2"), manifest(staging, "nginx:1", true)], [], 0);
  });

  test(`${mode}: a third privileged overlay is reported at its own path`, async () => {
    await check(extract, safeOverlays,
      [manifest(dev), manifest(qa, "nginx:1", true), manifest(prod, "nginx:2")], [privilegeFinding(qa)], 1);
  });

  test(`${mode}: changing the second Deployment in the same file is reported`, async () => {
    await check(extract, [sameFile(false, false)], [sameFile(false, true)], [privilegeFinding(dev)], 1);
  });

  test(`${mode}: changing the first Deployment in the same file is reported`, async () => {
    await check(extract, [sameFile(false, false)], [sameFile(true, false)], [privilegeFinding(dev)], 1);
  });

  test(`${mode}: file and image predicates match the event's own overlay`, async () => {
    const on = "k8s.privileged_enabled";
    const rules = [
      { id: "dev-file", on, where: { file: "k8s/dev/**" }, level: "hard" },
      { id: "dev-image", on, where: { image: "nginx:1" }, level: "hard" },
      { id: "prod-image", on, where: { image: "nginx:2" }, level: "hard" }
    ];
    await check(extract, safeOverlays,
      [manifest(dev, "nginx:1", true), manifest(prod, "nginx:2", true)], [
        privilegeFinding(dev),
        ["dev-file", containerId, dev],
        ["dev-image", containerId, dev],
        ["prod-image", containerId, prod]
      ], 1, rules);
  });
}

test("PR: Compose host networking is reported for the changed app", async () => {
  const compose = (path, image, hostNetwork = false) => ({
    path,
    content: `services:\n  app:\n    image: ${image}\n` + (hostNetwork ? "    network_mode: host\n" : "")
  });
  const a = "a/compose.yml";
  const b = "b/compose.yml";
  await check(extractPr, [compose(a, "nginx:1"), compose(b, "nginx:1")],
    [compose(a, "nginx:1", true), compose(b, "nginx:2")], [["no-host-network", "service:app", a]], 2);
});

const schemaA = "apps/a/prisma/schema.prisma";
const schemaB = "apps/b/prisma/schema.prisma";
const user = (path, fields) => ({ path, content: `model User {\n  id Int @id\n${fields}}\n` });
const email = "  email String\n";

test("PR: Prisma field removal survives an addition to the other User model", async () => {
  await check(extractPr, [user(schemaA, email), user(schemaB, email)],
    [user(schemaA, ""), user(schemaB, email + "  name String?\n")],
    [["no-db-field-removed", "db.field:User.email", schemaA]], 2);
});

test("PR: matching column names in different User models do not imply a rename", async () => {
  await check(extractPr, [user(schemaA, email), user(schemaB, "")],
    [user(schemaA, ""), user(schemaB, '  contact String @map("email")\n')],
    [["no-db-field-removed", "db.field:User.email", schemaA]], 2);
});

test("PR: removing one Prisma User reports just its model", async () => {
  await check(extractPr, [user(schemaA, email + "  name String?\n"), user(schemaB, email)],
    [user(schemaB, email)], [["no-db-model-removed", "db.model:User", schemaA]], 2);
});

test("PR: a removed User does not suppress field removal in the other schema", async () => {
  await check(extractPr, [user(schemaA, email), user(schemaB, "  name String?\n")],
    [user(schemaB, "")], [
      ["no-db-field-removed", "db.field:User.name", schemaB],
      ["no-db-model-removed", "db.model:User", schemaA]
    ], 2);
});

test("PR: a mapped Prisma model rename survives when the other User remains", async () => {
  const oldA = user(schemaA, email + "  @@map(\"users\")\n");
  const renamedA = { ...oldA, content: oldA.content.replace("model User", "model Account") };
  const { diff } = await check(extractPr, [oldA, user(schemaB, email)], [renamedA, user(schemaB, "")],
    [["no-db-field-removed", "db.field:User.email", schemaB]], 2);
  assert.deepEqual(diff.events.filter(e => e.type === "db.model_renamed")
    .map(e => [e.entityId, e.source.file, e.before, e.after]),
    [["db.model:Account", schemaA, "User", "Account"]]);
});

test("PR: removal predicates can match the base entity in its own file", async () => {
  const mapped = (path, table) => user(path, email + '  @@map("' + table + '")\n');
  const rule = {
    id: "remove-a-users", on: "db.model_removed", where: { mappedTable: "a_users" }, level: "hard"
  };
  const a = mapped(schemaA, "a_users");
  const b = mapped(schemaB, "b_users");
  await check(extractPr, [a, b], [b], [
    ["no-db-model-removed", "db.model:User", schemaA],
    ["remove-a-users", "db.model:User", schemaA]
  ], 1, [rule]);
});

test("PR: a route removed from billing still exists in shipping", async () => {
  const spec = (path, paths) => ({
    path, content: JSON.stringify({ openapi: "3.0.0", security: [{ bearerAuth: [] }], paths })
  });
  const billing = "billing/openapi.json";
  const shipping = "shipping/openapi.json";
  const status = description => ({ "/status": { get: { description } } });
  await check(extractPr, [spec(billing, status("Before")), spec(shipping, status("Before"))],
    [spec(billing, {}), spec(shipping, status("After"))],
    [["no-api-route-removed", "api.route:GET /status", billing]], 2);
});

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function writeFiles(dir, files) {
  for (const file of files) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
}

test("CLI: changed-from blocks the privileged dev overlay and reports its file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n1-same-id-"));
  try {
    git(dir, "init");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test User");
    git(dir, "config", "commit.gpgSign", "false");
    git(dir, "config", "core.autocrlf", "false");
    writeFiles(dir, safeOverlays);
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "base overlays");
    const base = git(dir, "rev-parse", "HEAD");
    writeFiles(dir, riskyDev);
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "edit both overlays");

    const result = spawnSync(process.execPath,
      [path.resolve("tools/cli.mjs"), "check", "--changed-from", base, dir, "--json"], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const { findings } = JSON.parse(result.stdout);
    assert.deepEqual(blockingFindings(findings), [privilegeFinding(dev)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
