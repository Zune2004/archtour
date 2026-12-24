import test from "node:test";
import assert from "node:assert/strict";

import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules, getExitCode } from "../tools/rules.mjs";

function check(baseFiles, headFiles, expected, exitCode = 0) {
  const base = extractFacts(baseFiles);
  const head = extractFacts(headFiles);
  assert.deepEqual(base.parseErrors, []);
  assert.deepEqual(head.parseErrors, []);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head);
  assert.deepEqual(findings.map(f => [f.ruleId, f.source.file]).sort(), expected);
  assert.equal(getExitCode(findings), exitCode);
  return findings;
}

const orderFile = "openapi.json";
const requestAdded = [["no-api-request-required-added", orderFile]];
const paramAdded = [["no-api-param-required-added", orderFile]];
const jsonFile = (path, doc) => ({ path, content: JSON.stringify(doc) });
const ref = $ref => ({ $ref });
const orderRef = ref("#/components/schemas/Order");
const body = schema => ({ content: { "application/json": { schema } } });

function orders(post, components = {}, pathItem = {}) {
  return jsonFile(orderFile, { openapi: "3.0.0", paths: { "/orders": { ...pathItem, post } }, components });
}

for (const [name, requestBody, requestBodies] of [
  ["inline request schema", null, undefined],
  ["local request schema ref", body(orderRef), undefined],
  ["local requestBody ref with a schema ref", ref("#/components/requestBodies/OrderBody"), { OrderBody: body(orderRef) }]
]) {
  test(`${name} detects a new required property`, () => {
    const spec = required => orders(
      { requestBody: requestBody ?? body({ required }) },
      { schemas: { Order: { required } }, requestBodies }
    );
    check([spec(["sku"])], [spec(["sku", "quantity"])], requestAdded);
  });
}

test("Swagger 2 body parameter resolves a local schema ref", () => {
  const spec = required => jsonFile(orderFile, {
    swagger: "2.0",
    paths: { "/orders": { post: { parameters: [{ name: "order", in: "body", schema: ref("#/definitions/Order") }] } } },
    definitions: { Order: { required } }
  });
  check([spec(["sku"])], [spec(["sku", "quantity"])], requestAdded);
});

for (const level of ["operation", "path"]) {
  test(`local parameter ref works at ${level} level`, () => {
    const params = { parameters: [ref("#/components/parameters/Tenant")] };
    const spec = required => orders(
      level === "operation" ? params : {},
      { parameters: { Tenant: { name: "tenant", in: "query", required } } },
      level === "path" ? params : {}
    );
    check([spec(false)], [spec(true)], paramAdded);
  });
}

test("allOf adds required properties from its referenced member", () => {
  const spec = required => orders(
    { requestBody: body({ allOf: [ref("#/components/schemas/Base"), { required: ["x"] }] }) },
    { schemas: { Base: { required } } }
  );
  check([spec(["sku"])], [spec(["sku", "quantity"])], requestAdded);
});

test("allOf adds required properties from its inline member", () => {
  const spec = required => orders(
    { requestBody: body({ allOf: [ref("#/components/schemas/Base"), { required }] }) },
    { schemas: { Base: { required: ["sku"] } } }
  );
  check([spec(["x"])], [spec(["x", "quantity"])], requestAdded);
});

test("anyOf and oneOf do not add required properties", () => {
  const spec = required => orders({
    requestBody: body({ anyOf: [{ required }], oneOf: [{ required }] })
  });
  check([spec([])], [spec(["quantity"])], []);
});

test("moving an inline body schema to a local ref preserves requirements", () => {
  const schema = { required: ["sku"] };
  check(
    [orders({ requestBody: body(schema) })],
    [orders({ requestBody: body(orderRef) }, { schemas: { Order: schema } })],
    []
  );
});

for (const [name, schema, schemas] of [
  ["allOf cycle", orderRef, { Order: { allOf: [orderRef] } }],
  ["direct ref cycle", orderRef, { Order: orderRef }],
  ["missing ref", orderRef, {}],
  ["external ref", ref("./x.yaml#/Order"), {}],
  ["non-string ref", ref(5), {}],
  ["malformed percent encoding", ref("#/components/schemas/%7"), {}],
  ["inherited ref", ref("#/components/schemas/constructor"), {}],
  ["prototype ref", ref("#/components/schemas/__proto__"), { ["__proto__"]: { required: ["quantity"] } }]
]) {
  test(`${name} is ignored safely`, () => {
    check([orders({})], [orders({ requestBody: body(schema) }, { schemas })], []);
  });
}

for (const [pointer, key] of [["a~1b", "a/b"], ["a~0b", "a~b"], ["%7BOrder%7D", "{Order}"]]) {
  test(`local schema ref decodes ${pointer}`, () => {
    const spec = required => orders(
      { requestBody: body(ref(`#/components/schemas/${pointer}`)) },
      { schemas: { [key]: { required } } }
    );
    check([spec(["sku"])], [spec(["sku", "quantity"])], requestAdded);
  });
}

function routes(file, route = "/status") {
  return jsonFile(file, {
    openapi: "3.0.0",
    security: [{ bearerAuth: [] }],
    paths: route ? { [route]: { get: {} } } : {}
  });
}

const billing = "billing/openapi.json";
const shipping = "shipping/openapi.json";
const catalog = "catalog/openapi.json";

for (const file of [billing, shipping]) {
  test(`removing a shared route from ${file} identifies that spec`, () => {
    check(
      [routes(billing), routes(shipping)],
      [routes(billing, file === billing ? null : "/status"), routes(shipping, file === shipping ? null : "/status")],
      [["no-api-route-removed", file]],
      2
    );
  });
}

test("deleting a redundant JSON spec leaves its YAML route", () => {
  const yaml = { path: "openapi.yaml", content: "openapi: 3.0.0\nsecurity: [{bearerAuth: []}]\npaths:\n  /status:\n    get: {}\n" };
  check([yaml, routes(orderFile)], [yaml], []);
});

test("replacing two deleted specs with a bundle preserves the route", () => {
  check([routes(billing), routes(shipping)], [routes("bundled.json")], []);
});

test("renaming a path parameter in one of two specs retains the route", () => {
  check(
    [routes(billing, "/users/{id}"), routes(shipping, "/users/{id}")],
    [routes(billing, "/users/{userId}"), routes(shipping, "/users/{id}")],
    []
  );
});

test("removing a shared route from two of three surviving specs reports both", () => {
  check(
    [routes(billing), routes(shipping), routes(catalog)],
    [routes(billing, null), routes(shipping), routes(catalog, null)],
    [["no-api-route-removed", billing], ["no-api-route-removed", catalog]],
    2
  );
});

const planFile = "tfplan.json";
const publicIngress = [["tf-public-ingress-added", planFile]];

function plan(type, after, before = null) {
  return jsonFile(planFile, {
    format_version: "1.2",
    terraform_version: "1.9.0",
    resource_changes: [{
      address: `${type}.example`,
      type,
      change: { actions: [before ? "update" : "create"], before, after }
    }]
  });
}

const azureRule = access => ({ direction: "Inbound", access, source_address_prefix: "Internet" });
const azureType = "azurerm_network_security_rule";
const azureGroup = "azurerm_network_security_group";

for (const [label, access, expected, exitCode] of [
  ["Deny", "Deny", [], 0],
  ["mixed-case deny", "dEnY", [], 0],
  ["Allow", "Allow", publicIngress, 2],
  ["omitted access", undefined, publicIngress, 2]
]) {
  test(`Azure inbound rule with ${label}`, () => {
    check([], [plan(azureType, azureRule(access))], expected, exitCode);
  });
}

test("changing an Azure inbound rule from Deny to Allow opens ingress", () => {
  check([], [plan(azureType, azureRule("Allow"), azureRule("Deny"))], publicIngress, 2);
});

test("changing an Azure inbound rule from Allow to Deny closes ingress", () => {
  check([], [plan(azureType, azureRule("Deny"), azureRule("Allow"))], []);
});

test("Azure inline security rules distinguish Deny and Allow", () => {
  check([], [plan(azureGroup, { security_rule: [azureRule("Deny")] })], []);
  check([], [plan(azureGroup, { security_rule: [azureRule("Deny"), azureRule("Allow")] })], publicIngress, 2);
});

for (const [label, rules, expected, exitCode] of [
  ["deny with no allow", { deny: [{ protocol: "tcp" }] }, [], 0],
  ["deny with empty allow", { deny: [{ protocol: "tcp" }], allow: [] }, [], 0],
  ["deny and allow", { deny: [{ protocol: "tcp" }], allow: [{ protocol: "udp" }] }, publicIngress, 2],
  ["allow only", { allow: [{ protocol: "tcp" }] }, publicIngress, 2],
  ["neither deny nor allow", {}, publicIngress, 2]
]) {
  test(`Google public firewall with ${label}`, () => {
    check([], [plan("google_compute_firewall", { source_ranges: ["0.0.0.0/0"], ...rules })], expected, exitCode);
  });
}

const podFile = "pod.json";
const hostMount = [["no-k8s-host-path-mount", podFile]];

function container(name, mounted = false) {
  return {
    name,
    image: "nginx:1.25",
    resources: { limits: { cpu: "100m", memory: "64Mi" } },
    ...(mounted ? { volumeMounts: [{ name: "host-logs", mountPath: "/logs" }] } : {})
  };
}

function pod(containers, initContainers = []) {
  return jsonFile(podFile, {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "example" },
    spec: {
      securityContext: { runAsNonRoot: true },
      volumes: [{ name: "host-logs", hostPath: { path: "/var/log" } }],
      containers,
      initContainers
    }
  });
}

test("adding metrics without mounts beside logs adds no hostPath finding", () => {
  const logs = container("logs", true);
  check([pod([logs])], [pod([logs, container("metrics")])], []);
});

test("new pod reports only logs for an explicitly mounted hostPath", () => {
  const findings = check([], [pod([container("logs", true), container("metrics")])], hostMount, 2);
  assert.deepEqual(findings.map(f => f.event.entityId), ["Pod/default/example/logs"]);
});

test("a hostPath mounted by an init container is reported only for that container", () => {
  const findings = check([], [pod([container("metrics")], [container("init", true)])], hostMount, 2);
  assert.deepEqual(findings.map(f => f.event.entityId), ["Pod/default/example/init"]);
});

test("new pod with no explicit hostPath mounts retains the fallback", () => {
  const findings = check([], [pod([container("logs")])], hostMount, 2);
  assert.deepEqual(findings.map(f => f.event.entityId), ["Pod/default/example/logs"]);
});
