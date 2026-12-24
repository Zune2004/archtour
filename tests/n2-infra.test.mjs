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
  const diff = diffFacts(base, head);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diff, base, head);
  assert.deepEqual(
    findings.map(f => [f.ruleId, f.event.entityId]).sort(),
    expected.slice().sort()
  );
  assert.equal(getExitCode(findings), exitCode);
  return { findings, diff };
}

const jsonFile = (path, doc) => ({ path, content: JSON.stringify(doc) });

// A. Terraform google_storage_bucket_iam_policy policy_data

const planFile = "tfplan.json";
const iamPolicyType = "google_storage_bucket_iam_policy";
const iamPolicyId = `tf.resource:${iamPolicyType}.example`;
const bucketPublic = [["tf-bucket-public", iamPolicyId]];

function tfPlan(type, after, before = null, extraChange = {}) {
  return jsonFile(planFile, {
    format_version: "1.2",
    terraform_version: "1.9.0",
    resource_changes: [{
      address: `${type}.example`,
      type,
      change: {
        actions: [before ? "update" : "create"],
        before,
        after,
        ...extraChange
      }
    }]
  });
}

function policyData(members, role = "roles/storage.objectViewer") {
  return JSON.stringify({ bindings: [{ role, members }] });
}

test("A: a new google_storage_bucket_iam_policy granting allUsers is public", () => {
  check([], [tfPlan(iamPolicyType, { policy_data: policyData(["allUsers"]) })], bucketPublic, 1);
});

test("A: a new google_storage_bucket_iam_policy granting allAuthenticatedUsers is public", () => {
  check([], [tfPlan(iamPolicyType, { policy_data: policyData(["allAuthenticatedUsers"]) })], bucketPublic, 1);
});

test("A: updating a google_storage_bucket_iam_policy from private to allUsers is public", () => {
  check(
    [tfPlan(iamPolicyType, { policy_data: policyData(["user:a@example.com"]) })],
    [tfPlan(iamPolicyType, { policy_data: policyData(["allUsers"]) }, { policy_data: policyData(["user:a@example.com"]) })],
    bucketPublic,
    1
  );
});

test("A: a google_storage_bucket_iam_policy with only a user member is not public", () => {
  check([], [tfPlan(iamPolicyType, { policy_data: policyData(["user:a@example.com"]) })], []);
});

test("A: the same public policy in before and after is not a new finding", () => {
  const publicPolicy = { policy_data: policyData(["allUsers"]) };
  check([tfPlan(iamPolicyType, publicPolicy)], [tfPlan(iamPolicyType, publicPolicy, publicPolicy)], []);
});

test("A: policy_data null is ignored", () => {
  check([], [tfPlan(iamPolicyType, { policy_data: null })], []);
});

test("A: policy_data unknown after apply is ignored", () => {
  check(
    [],
    [tfPlan(iamPolicyType, { policy_data: null }, null, { after_unknown: { policy_data: true } })],
    []
  );
});

test("A: invalid JSON in policy_data is ignored without throwing", () => {
  check([], [tfPlan(iamPolicyType, { policy_data: "{not valid json" })], []);
});

// B. OpenAPI empty security requirement {} means anonymous access is allowed

const apiFile = "openapi.json";
const orderRouteId = "api.route:GET /orders";
const securityRemoved = [["no-api-security-removed", orderRouteId]];
const newRoutePublic = [["api-new-route-public", orderRouteId]];

function routeSpec({ op = {}, rootSecurity } = {}) {
  const doc = {
    openapi: "3.0.0",
    paths: { "/orders": { get: op } }
  };
  if (rootSecurity !== undefined) doc.security = rootSecurity;
  return jsonFile(apiFile, doc);
}

const securitySpec = (level, security) => level === "root"
  ? routeSpec({ rootSecurity: security })
  : routeSpec({ op: { security } });

const apiKey = { apiKey: [] };
const anon = {};

for (const level of ["operation", "root"]) {
  test(`B: new route with [{}] at ${level} level is public`, () => {
    check([], [securitySpec(level, [anon])], newRoutePublic, 0);
  });

  test(`B: new route with [{}, {apiKey: []}] at ${level} level is public`, () => {
    check([], [securitySpec(level, [anon, apiKey])], newRoutePublic, 0);
  });

  test(`B: [apiKey] -> [{}, apiKey] at ${level} level removes security`, () => {
    check(
      [securitySpec(level, [apiKey])],
      [securitySpec(level, [anon, apiKey])],
      securityRemoved,
      1
    );
  });

  test(`B: [apiKey] -> [{}] at ${level} level removes security`, () => {
    check(
      [securitySpec(level, [apiKey])],
      [securitySpec(level, [anon])],
      securityRemoved,
      1
    );
  });

  test(`B: [{}, apiKey] -> [] at ${level} level does not report security removed`, () => {
    check(
      [securitySpec(level, [anon, apiKey])],
      [securitySpec(level, [])],
      []
    );
  });

  test(`B: [{}, apiKey] -> [apiKey] at ${level} level reports nothing`, () => {
    check(
      [securitySpec(level, [anon, apiKey])],
      [securitySpec(level, [apiKey])],
      []
    );
  });
}

test("B: an operation with its own [apiKey] stays secured when the root is [{}]", () => {
  const spec = routeSpec({ op: { security: [apiKey] }, rootSecurity: [anon] });
  check([], [spec], []);
});

// C. OpenAPI trace operation removal

test("C: removing a trace operation reports no-api-route-removed", () => {
  const withTrace = jsonFile(apiFile, {
    openapi: "3.0.0",
    security: [apiKey],
    paths: { "/orders": { get: {}, trace: {} } }
  });
  const withoutTrace = jsonFile(apiFile, {
    openapi: "3.0.0",
    security: [apiKey],
    paths: { "/orders": { get: {} } }
  });
  check([withTrace], [withoutTrace], [["no-api-route-removed", "api.route:TRACE /orders"]], 2);
});

// D. Kubernetes container that was non-root and is no longer

const deployFile = "deploy.json";
const containerId = "Deployment/default/web/web";
const runAsRoot = [["no-k8s-run-as-root", containerId]];

function deployment(securityContext) {
  const container = {
    name: "web",
    image: "nginx:1.25",
    resources: { limits: { cpu: "100m", memory: "64Mi" } }
  };
  if (securityContext !== undefined) container.securityContext = securityContext;
  return jsonFile(deployFile, {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "web" },
    spec: { template: { spec: { containers: [container] } } }
  });
}

test("D: runAsUser 1000 to unset is no-k8s-run-as-root with before non-root", () => {
  const { findings } = check(
    [deployment({ runAsUser: 1000 })],
    [deployment(undefined)],
    runAsRoot,
    2
  );
  assert.equal(findings[0].level, "soft");
  assert.equal(findings[0].event.before, "non-root");
});

test("D: runAsUser 1000 to runAsNonRoot false is no-k8s-run-as-root with before non-root", () => {
  const { findings } = check(
    [deployment({ runAsUser: 1000 })],
    [deployment({ runAsNonRoot: false })],
    runAsRoot,
    2
  );
  assert.equal(findings[0].level, "soft");
  assert.equal(findings[0].event.before, "non-root");
});

test("D: unset to unset gives no finding", () => {
  check([deployment(undefined)], [deployment(undefined)], []);
});

test("D: runAsUser 1000 to 2000 gives no finding", () => {
  check([deployment({ runAsUser: 1000 })], [deployment({ runAsUser: 2000 })], []);
});

test("D: runAsUser 1000 to runAsNonRoot true gives no finding", () => {
  check([deployment({ runAsUser: 1000 })], [deployment({ runAsNonRoot: true })], []);
});

test("D: unset to runAsNonRoot false gives no finding", () => {
  check([deployment(undefined)], [deployment({ runAsNonRoot: false })], []);
});

test("D: runAsUser 1000 to 0 keeps the finding and reports before non-root", () => {
  const { findings } = check(
    [deployment({ runAsUser: 1000 })],
    [deployment({ runAsUser: 0 })],
    runAsRoot,
    2
  );
  assert.equal(findings[0].event.before, "non-root");
});

test("D: runAsNonRoot true to unset keeps the finding and reports before non-root", () => {
  const { findings } = check(
    [deployment({ runAsNonRoot: true })],
    [deployment(undefined)],
    runAsRoot,
    2
  );
  assert.equal(findings[0].event.before, "non-root");
});

// E. New Ingress without TLS message

const ingressFile = "ingress.json";
const ingressId = "Ingress/default/web";

function ingress() {
  return jsonFile(ingressFile, {
    apiVersion: "networking.k8s.io/v1",
    kind: "Ingress",
    metadata: { name: "web" },
    spec: { rules: [] }
  });
}

test("E: a new Ingress without TLS says it has no TLS configuration", () => {
  const { findings } = check(
    [],
    [ingress()],
    [["no-k8s-ingress-tls-removed", ingressId]],
    1
  );
  assert.equal(findings[0].level, "hard");
  assert.equal(findings[0].event.message, "New ingress 'web' has no TLS configuration");
  assert.ok(!findings[0].event.message.includes("removed"));
});
