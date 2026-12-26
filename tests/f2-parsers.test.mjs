import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { discoverFiles } from "../tools/scan.mjs";

const CLI = path.resolve("tools/cli.mjs");

function assertFindings(base, head, expected) {
  const result = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head);
  assert.deepEqual(result.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]), expected);
  return result.findings;
}

function folderFacts(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const { files: discovered } = discoverFiles(dir);
  return extractFacts(discovered, { rootDir: dir });
}

function compareDirs(t, before, after) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f2-parsers-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const base = folderFacts(path.join(dir, "base"), before);
  const head = folderFacts(path.join(dir, "head"), after);
  const diff = diffFacts(base, head);
  const result = evaluateRules(RECOMMENDED_RULES, diff, base, head);
  return { base, head, diff, findings: result.findings };
}

function check(t, before, after, expected) {
  const result = compareDirs(t, before, after);
  assert.deepEqual(
    result.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]),
    expected
  );
  return result;
}

function edit(t, file, before, after, expected) {
  return check(t, { [file]: before }, { [file]: after }, expected);
}

function sortedFindings(result) {
  return result.findings
    .map(f => [f.ruleId, f.event?.entityId, f.source?.file])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

// ---------------------------------------------------------------------------
// 1. Compose interpolation: ${VAR}, ${VAR:-default}, ${VAR-default}, $VAR
// ---------------------------------------------------------------------------

const composeFile = "compose.yml";
const composePrivilege = [["no-privileged-containers", "service:web", composeFile]];
const composeHostNetwork = [["no-host-network", "service:web", composeFile]];
const composePublicPort = [["no-all-interfaces-port-binding", "service:web", composeFile]];

function composeHead(body) {
  return "services:\n  web:\n    image: nginx\n" + body;
}

for (const [label, port, bindAll] of [
  ["${HOST:-0.0.0.0}", "'${HOST:-0.0.0.0}:8080:80'", true],
  ["${HOST-0.0.0.0}", "'${HOST-0.0.0.0}:8080:80'", true],
  ["${HOST} unresolved", "'${HOST}:8080:80'", true],
  ["$HOST unresolved", "'$HOST:8080:80'", true],
  ["${HOST:-127.0.0.1} loopback default", "'${HOST:-127.0.0.1}:8080:80'", false]
]) {
  test(`Compose port binding default with ${label}`, t => {
    check(t, {}, { [composeFile]: composeHead(`    ports:\n      - ${port}\n`) },
      bindAll ? composePublicPort : []);
  });
}

for (const [label, value, privileged] of [
  ["${PRIV:-true}", "${PRIV:-true}", true],
  ["${PRIV-true}", "${PRIV-true}", true],
  ["${PRIV} unresolved", "${PRIV}", true],
  ["$PRIV unresolved", "$PRIV", true],
  ["${PRIV:-false}", "${PRIV:-false}", false]
]) {
  test(`Compose privileged default with ${label}`, t => {
    check(t, {}, { [composeFile]: composeHead(`    privileged: "${value}"\n`) },
      privileged ? composePrivilege : []);
  });
}

for (const [label, value, host] of [
  ["${NET:-host}", "${NET:-host}", true],
  ["${NET-host}", "${NET-host}", true],
  ["${NET:-bridge}", "${NET:-bridge}", false],
  ["${NET} unresolved", "${NET}", false],
  ["$NET unresolved", "$NET", false]
]) {
  test(`Compose network_mode default with ${label}`, t => {
    check(t, {}, { [composeFile]: composeHead(`    network_mode: "${value}"\n`) },
      host ? composeHostNetwork : []);
  });
}

for (const [label, source] of [
  ["${SRC:-/var/log}", "${SRC:-/var/log}"],
  ["${SRC-/var/log}", "${SRC-/var/log}"]
]) {
  test(`Compose volume source default with ${label}`, t => {
    const result = check(t, {}, {
      [composeFile]: composeHead(`    volumes:\n      - "${source}:/logs"\n`)
    }, []);
    const entity = result.head.entities.find(e => e.id === "service:web");
    assert.deepEqual(entity.attrs.hostMounts, ["/var/log"]);
    const diff = diffFacts(result.base, result.head);
    assert.ok(diff.events.some(e => e.type === "service.host_mount_added" && e.after === "/var/log"),
      "expected service.host_mount_added for the resolved default volume source");
  });
}

for (const [label, source] of [
  ["${SRC} unresolved", "${SRC}"],
  ["$SRC unresolved", "$SRC"]
]) {
  test(`Compose volume source with ${label} is not treated as a host mount`, t => {
    const result = check(t, {}, {
      [composeFile]: composeHead(`    volumes:\n      - "${source}:/logs"\n`)
    }, []);
    const entity = result.head.entities.find(e => e.id === "service:web");
    assert.deepEqual(entity.attrs.hostMounts, []);
  });
}

test("Compose docker socket volume with ${SOCK:-...} default is reported", t => {
  check(t, {}, {
    [composeFile]: composeHead("    privileged: false\n    volumes:\n      - \"${SOCK:-/var/run/docker.sock}:${DEST:-/sock}\"\n")
  }, [["no-docker-socket-mount", "service:web", composeFile]]);
});

// ---------------------------------------------------------------------------
// 2. OpenAPI
// ---------------------------------------------------------------------------

const openApiFile = "openapi.json";
const jsonFile = (file, doc) => ({ path: file, content: JSON.stringify(doc) });
const routeId = "api.route:GET /items";
const paramRequired = [["no-api-param-required-added", routeId, openApiFile]];
const securityRemoved = [["no-api-security-removed", routeId, openApiFile]];
const security = [{ apiKey: [] }];

function apiSpec({ rootSecurity = security, pathItem = {}, components = {} } = {}) {
  const doc = {
    openapi: "3.0.0",
    paths: { "/items": { get: {}, ...pathItem } }
  };
  if (rootSecurity != null) doc.security = rootSecurity;
  if (Object.keys(components).length > 0) doc.components = components;
  return doc;
}

test("OpenAPI path-level parameter becoming required is reported", t => {
  const spec = required => jsonFile(openApiFile, apiSpec({
    pathItem: { parameters: [{ name: "tenant", in: "query", required }] }
  }));
  check(t, { [openApiFile]: spec(false).content }, { [openApiFile]: spec(true).content }, paramRequired);
});

test("OpenAPI parameter through $ref to components.parameters becoming required is reported", t => {
  const spec = required => jsonFile(openApiFile, apiSpec({
    pathItem: { parameters: [{ $ref: "#/components/parameters/Tenant" }] },
    components: { parameters: { Tenant: { name: "tenant", in: "query", required } } }
  }));
  check(t, { [openApiFile]: spec(false).content }, { [openApiFile]: spec(true).content }, paramRequired);
});

test("OpenAPI operation parameter becoming required is reported", t => {
  const spec = required => jsonFile(openApiFile, apiSpec({
    pathItem: { get: { parameters: [{ name: "tenant", in: "query", required }] } }
  }));
  edit(t, openApiFile, spec(false).content, spec(true).content, paramRequired);
});

// Documented not checked (README known gaps): removed response field and removed enum value
// are OpenAPI schema/type changes, which Archtour does not inspect. Listed in FINDINGS.md.

test("OpenAPI root security removed is reported as hard", t => {
  const base = jsonFile(openApiFile, apiSpec({ rootSecurity: security }));
  const head = jsonFile(openApiFile, apiSpec({ rootSecurity: null }));
  const { findings } = edit(t, openApiFile, base.content, head.content, securityRemoved);
  assert.equal(findings[0].level, "hard");
});

test("OpenAPI security removed at one operation is reported", t => {
  const spec = opSecurity => jsonFile(openApiFile, apiSpec({
    pathItem: { get: { security: opSecurity } }
  }));
  edit(t, openApiFile, spec(security).content, spec([]).content, securityRemoved);
});

// ---------------------------------------------------------------------------
// 3. Protobuf
// ---------------------------------------------------------------------------

const protoFile = "schema.proto";
const protoCompare = (before, after) => {
  const base = extractFacts([{ path: protoFile, content: before }]);
  const head = extractFacts([{ path: protoFile, content: after }]);
  const diff = diffFacts(base, head);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diff, base, head);
  return { base, head, diff, findings };
};

test("Protobuf field moved into and out of a oneof tracks oneof without false removals", () => {
  const plain = 'syntax = "proto3";\nmessage Event { string tag = 3; }\n';
  const inOneof = 'syntax = "proto3";\nmessage Event { oneof choice { string tag = 3; } }\n';

  const into = protoCompare(plain, inOneof);
  assert.deepEqual(into.findings.map(f => [f.ruleId, f.event?.entityId]), []);
  assert.equal(into.base.entities.find(e => e.id === "proto.field:Event.tag").attrs.oneof, null);
  assert.equal(into.head.entities.find(e => e.id === "proto.field:Event.tag").attrs.oneof, "choice");

  const out = protoCompare(inOneof, plain);
  assert.deepEqual(out.findings.map(f => [f.ruleId, f.event?.entityId]), []);
  assert.equal(out.base.entities.find(e => e.id === "proto.field:Event.tag").attrs.oneof, "choice");
  assert.equal(out.head.entities.find(e => e.id === "proto.field:Event.tag").attrs.oneof, null);
});

test("Protobuf map value type change is reported", () => {
  const schema = value => `syntax = "proto3";\nmessage Event { map<string, ${value}> labels = 3; }\n`;
  const r = protoCompare(schema("string"), schema("int32"));
  assert.deepEqual(r.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]), [
    ["proto-field-type-changed", "proto.field:Event.labels", protoFile]
  ]);
});

test("Protobuf nested messages with the same short name in different parents stay distinct", () => {
  const schema = type => `syntax = "proto3";
message A { message Payload { string x = 1; } }
message B { message Payload { ${type} x = 1; } }
`;
  const r = protoCompare(schema("string"), schema("int32"));
  assert.deepEqual(r.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]), [
    ["proto-field-type-changed", "proto.field:B.Payload.x", protoFile]
  ]);
});

test("Protobuf enum value renumbered produces enum_number_changed event only", () => {
  const schema = ok => `syntax = "proto3";\nenum Status { UNKNOWN = 0; OK = ${ok}; }\n`;
  const r = protoCompare(schema(1), schema(2));
  assert.deepEqual(r.findings.map(f => [f.ruleId, f.event?.entityId]), []);
  const ev = r.diff.events.find(e => e.type === "proto.enum_number_changed");
  assert.ok(ev, "expected proto.enum_number_changed event");
  assert.deepEqual([ev.entityId, ev.before, ev.after], ["proto.enum:Status", 1, 2]);
});

test("Protobuf optional added and removed produces no finding", () => {
  const plain = 'syntax = "proto3";\nmessage Event { string tag = 3; }\n';
  const optional = 'syntax = "proto3";\nmessage Event { optional string tag = 3; }\n';
  assert.deepEqual(protoCompare(plain, optional).findings.map(f => [f.ruleId, f.event?.entityId]), []);
  assert.deepEqual(protoCompare(optional, plain).findings.map(f => [f.ruleId, f.event?.entityId]), []);
});

test("Protobuf rpc becoming streaming is reported", () => {
  const schema = response => `syntax = "proto3";
message Req {}
message Res {}
service API { rpc Get(Req) returns (${response}); }
`;
  const r = protoCompare(schema("Res"), schema("stream Res"));
  assert.deepEqual(r.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]), [
    ["proto-rpc-signature-changed", "proto.service:API", protoFile]
  ]);
});

// ---------------------------------------------------------------------------
// 4. Terraform plan JSON
// ---------------------------------------------------------------------------

const planFile = "tfplan.json";

function tfPlan(resourceChanges) {
  return jsonFile(planFile, {
    format_version: "1.2",
    terraform_version: "1.9.0",
    resource_changes: resourceChanges
  });
}

function tfChange(address, type, actions, before = null, after = null) {
  return {
    address,
    type,
    change: { actions, before, after }
  };
}

for (const actions of [["delete", "create"], ["create", "delete"]]) {
  test(`Terraform stateful replace with actions ${actions.join(",")} is reported`, t => {
    const plan = tfPlan([tfChange("aws_db_instance.example", "aws_db_instance", actions,
      { instance_class: "db.t3.micro" }, { instance_class: "db.t3.small" })]);
    edit(t, planFile, "{}", plan.content, [
      ["tf-stateful-resource-replaced", "tf.resource:aws_db_instance.example", planFile]
    ]);
  });
}

test("Terraform stateful resource inside a module is reported", t => {
  const plan = tfPlan([tfChange("module.db.aws_db_instance.main", "aws_db_instance", ["delete"],
    { instance_class: "db.t3.micro" }, null)]);
  const { findings } = edit(t, planFile, "{}", plan.content, [
    ["tf-stateful-resource-deleted", "tf.resource:module.db.aws_db_instance.main", planFile]
  ]);
  assert.equal(findings[0].level, "hard");
});

test("Terraform stateful resources with count and for_each addresses are reported", t => {
  const plan = tfPlan([
    tfChange("aws_db_instance.main[0]", "aws_db_instance", ["delete"], { instance_class: "db.t3.micro" }, null),
    tfChange('aws_db_instance.main["primary"]', "aws_db_instance", ["delete"], { instance_class: "db.t3.micro" }, null)
  ]);
  const result = compareDirs(t, { [planFile]: "{}" }, { [planFile]: plan.content });
  assert.deepEqual(sortedFindings(result), [
    ["tf-stateful-resource-deleted", 'tf.resource:aws_db_instance.main["primary"]', planFile],
    ["tf-stateful-resource-deleted", "tf.resource:aws_db_instance.main[0]", planFile]
  ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
});

test("Terraform moved resource with no-op action is not reported", t => {
  const plan = tfPlan([{
    address: "aws_instance.new",
    previous_address: "aws_instance.old",
    type: "aws_instance",
    change: { actions: ["no-op"], before: { ami: "ami-1" }, after: { ami: "ami-1" } }
  }]);
  edit(t, planFile, "{}", plan.content, []);
});

// Documented not checked (GUARDRAILS 8.6 What Cannot Be Seen): an ingress CIDR that is unknown
// until apply (after_unknown) cannot be inspected before apply. Listed in FINDINGS.md.

// ---------------------------------------------------------------------------
// 5. One file fails to parse while another file in the same folder removes something
// ---------------------------------------------------------------------------

test("Prisma table/model removed in one file is still reported when another file in the folder fails to parse", t => {
  const before = {
    "db/schema.prisma": "model User {\n  id Int @id\n}\nmodel Order {\n  id Int @id\n}\n",
    "db/compose.yml": "services:\n  db:\n    image: postgres\n"
  };
  const after = {
    "db/schema.prisma": "model User {\n  id Int @id\n}\n",
    "db/compose.yml": "services:\n  db: [\n"
  };
  const result = compareDirs(t, before, after);
  assert.deepEqual(sortedFindings(result), [
    ["no-db-model-removed", "db.model:Order", "db/schema.prisma"],
    ["parse-error-head", "file:db/compose.yml", "db/compose.yml"]
  ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
});

test("OpenAPI route removed in one file is still reported when another file in the folder fails to parse", t => {
  const spec = (routes) => JSON.stringify({
    openapi: "3.0.0",
    security: [{ apiKey: [] }],
    paths: routes
  });
  const before = {
    "api/openapi-broken.yaml": "openapi: 3.0.0\nsecurity:\n  - apiKey: []\npaths:\n  /ok:\n    get: {}\n",
    "api/routes.json": spec({ "/ok": { get: {} }, "/orders": { get: {} } })
  };
  const after = {
    "api/openapi-broken.yaml": "openapi: \"3.0.0\"\npaths:\n\t{\n",
    "api/routes.json": spec({ "/ok": { get: {} } })
  };
  const result = compareDirs(t, before, after);
  assert.deepEqual(sortedFindings(result), [
    ["no-api-route-removed", "api.route:GET /orders", "api/routes.json"],
    ["parse-error-head", "file:api/openapi-broken.yaml", "api/openapi-broken.yaml"]
  ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
});

test("Compose service removed in one file is still reported when another file in the folder fails to parse", t => {
  const before = {
    "svc/broken.yml": "services:\n  a:\n    image: nginx\n",
    "svc/services.yml": "services:\n  keep:\n    image: nginx\n  web:\n    image: nginx\n"
  };
  const after = {
    "svc/broken.yml": "services:\n  a: [\n",
    "svc/services.yml": "services:\n  keep:\n    image: nginx\n"
  };
  const result = compareDirs(t, before, after);
  assert.deepEqual(sortedFindings(result), [
    ["parse-error-head", "file:svc/broken.yml", "svc/broken.yml"]
  ]);
  assert.ok(result.diff.events.some(e => e.type === "entity.removed" && e.entityId === "service:web"),
    "expected service removal in svc/services.yml to still be reported");
});

// ---------------------------------------------------------------------------
// 6. archtour baseline ratchet: one finding fixed, a new one on another resource
// ---------------------------------------------------------------------------

test("baseline with one finding fixed and a new one of the same rule reports the new state finding and no ratchet", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f2-baseline-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "compose.yml");
  fs.writeFileSync(file, "services:\n  old:\n    image: nginx\n    network_mode: host\n");

  const baselineRun = spawnSync(process.execPath, [CLI, "baseline", dir], { encoding: "utf8" });
  assert.equal(baselineRun.status, 0, baselineRun.stderr);
  const baselineFile = path.join(dir, ".archtour", "baseline.json");
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile, "utf8")), {
    archtourVersion: pkg.version, "no-host-network": 1
  });

  // old finding is fixed, a new finding of the same rule appears on another resource
  fs.writeFileSync(file, "services:\n  new:\n    image: nginx\n    network_mode: host\n");

  const stateRun = spawnSync(process.execPath, [CLI, "check", "--state", dir, "--json"], { encoding: "utf8" });
  assert.equal(stateRun.status, 0, stateRun.stderr);
  const parsed = JSON.parse(stateRun.stdout);
  assert.deepEqual(
    parsed.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]),
    [["no-host-network", "service:new", "compose.yml"]]
  );
  assert.ok(!parsed.findings.some(f => String(f.message || "").includes("ratchet:")),
    "count stayed 1 -> 1, so docs/GUARDRAILS.md 5.2 says no ratchet finding is emitted");
});
