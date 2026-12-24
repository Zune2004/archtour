import test from "node:test";
import assert from "node:assert/strict";
import { diffFacts } from "../tools/facts-diff.mjs";
import { extractFacts } from "../tools/facts.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";

const web = "k8s/web.yaml";

function workload({
  kind = "Deployment", apiVersion = "apps/v1", name = "web", privileged = false,
  hostIPC = false, hostPID = false, hostNetwork = false
} = {}) {
  const podSpec = `hostIPC: ${hostIPC}
hostPID: ${hostPID}
hostNetwork: ${hostNetwork}
containers:
  - name: web
    image: nginx:1
    securityContext:
      runAsNonRoot: true
      privileged: ${privileged}
    resources:
      limits:
        cpu: 100m
        memory: 64Mi`;
  const spec = kind === "Pod" ? indent(podSpec, 2) : `  template:
    spec:
${indent(podSpec, 6)}`;
  return `apiVersion: ${apiVersion}
kind: ${kind}
metadata:
  name: ${name}
spec:
${spec}`;
}

function indent(text, spaces) {
  return text.replace(/^/gm, " ".repeat(spaces));
}

function list(items, kind = "List") {
  return `apiVersion: v1
kind: ${kind}
items:
${items.map(item => indent(item, 4).replace(/^    /, "  - ")).join("\n")}`;
}

function service(type) {
  return `apiVersion: v1
kind: Service
metadata: {name: web}
spec: {type: ${type}}`;
}

function edit(before, after, expected) {
  const base = extractFacts(before == null ? [] : [{ path: web, content: before }]);
  const head = extractFacts([{ path: web, content: after }]);
  assert.deepEqual([...base.errors, ...head.errors], []);
  const diff = diffFacts(base, head);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diff, base, head);
  assert.deepEqual(findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]), expected);
  return { findings, events: diff.events, head };
}

test("A Deployment in a List becomes privileged at the item's line", () => {
  const { findings } = edit(list([service("ClusterIP"), workload()]),
    list([service("ClusterIP"), workload({ privileged: true })]),
    [["no-k8s-privileged-containers", "Deployment/default/web/web", web]]);
  assert.equal(findings[0].level, "hard");
  assert.equal(findings[0].source.line, 8);
});

test("Moving a harmless Deployment into a List in the same file stays silent", () => {
  const { head } = edit(workload(), list([workload()]), []);
  assert.deepEqual(head.entities.map(e => e.id).sort(), ["Deployment/default/web", "Deployment/default/web/web"]);
});

test("A Service becoming a LoadBalancer has the same rule in a List and a ServiceList", () => {
  const expected = [["no-k8s-service-exposed", "Service/default/web", web]];
  edit(service("ClusterIP"), service("LoadBalancer"), expected);
  for (const kind of ["List", "ServiceList"]) {
    edit(list([service("ClusterIP")], kind), list([service("LoadBalancer")], kind), expected);
  }
});

test("A nested List is checked", () => {
  const { findings } = edit(list([list([workload()])]),
    list([list([workload({ privileged: true })])]),
    [["no-k8s-privileged-containers", "Deployment/default/web/web", web]]);
  assert.equal(findings[0].source.line, 7);
});

test("Lists with missing, null, or string items stay silent", () => {
  for (const kind of ["List", "DeploymentList"]) {
    for (const items of ["", "\nitems: null", "\nitems: [invalid, another]"]) {
      const { head } = edit(null, `apiVersion: v1\nkind: ${kind}${items}`, []);
      assert.deepEqual(head.entities, []);
    }
  }
});

test("A CustomResourceDefinitionList of CRDs stays silent", () => {
  const crd = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: widgets.example.com}
spec:
  versions:
    - name: v1
      schema:
        openAPIV3Schema:
          properties:
            containers: {type: array}`;
  const { head } = edit(null, list([crd], "CustomResourceDefinitionList"), []);
  assert.deepEqual(head.entities, []);
});

test("A List of 500 Deployments is checked within five seconds of CPU time", () => {
  const workloads = Array.from({ length: 500 }, (_, i) => workload({ name: `web-${i}` }));
  const before = list(workloads);
  workloads[499] = workload({ name: "web-499", privileged: true });
  const after = list(workloads);
  const start = process.cpuUsage();
  const { head } = edit(before, after,
    [["no-k8s-privileged-containers", "Deployment/default/web-499/web", web]]);
  const { user, system } = process.cpuUsage(start);
  assert.equal(head.entities.filter(e => e.kind === "k8s.workload").length, 500);
  assert.ok(user + system < 5_000_000, `CPU time: ${(user + system) / 1000} ms`);
});

for (const [kind, apiVersion] of [
  ["Deployment", "apps/v1"], ["Pod", "v1"], ["Rollout", "argoproj.io/v1alpha1"]
]) {
  test(`hostIPC enabled on ${kind === "Pod" ? "a new" : "an existing"} ${kind} produces one finding`, () => {
    const options = { kind, apiVersion };
    const { findings } = edit(kind === "Pod" ? null : workload(options), workload({ ...options, hostIPC: true }),
      [["no-k8s-host-network-or-pid", `${kind}/default/web/web`, web]]);
    assert.equal(findings[0].event.type, "k8s.host_ipc_enabled");
  });
}

test("Unchanged and removed hostIPC stay silent", () => {
  const enabled = workload({ hostIPC: true });
  edit(enabled, enabled, []);
  edit(enabled, workload().replace("      hostIPC: false\n", ""), []);
});

test("hostPID merges with hostIPC the same way it merges with hostNetwork", () => {
  const expected = [["no-k8s-host-network-or-pid", "Deployment/default/web/web", web]];
  for (const [flag, types] of [
    ["hostNetwork", ["k8s.host_network_enabled", "k8s.host_pid_enabled"]],
    ["hostIPC", ["k8s.host_ipc_enabled", "k8s.host_pid_enabled"]]
  ]) {
    const { events } = edit(workload(), workload({ hostPID: true, [flag]: true }), expected);
    assert.deepEqual(events.filter(e => e.type.startsWith("k8s.host_")).map(e => e.type).sort(), types);
  }
});
