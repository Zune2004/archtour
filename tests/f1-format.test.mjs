import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractFactsWithCache } from "../tools/changed.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { extractFacts } from "../tools/facts.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { discoverFiles } from "../tools/scan.mjs";

const web = "k8s/web.yaml";

function workload({
  kind = "Deployment", apiVersion = "apps/v1", privileged = false, annotation = false,
  bare = false, image = "nginx:1"
} = {}) {
  return `apiVersion: ${apiVersion}
kind: ${kind}
metadata:
  name: web
${annotation ? "  annotations:\n    services: web\n" : ""}spec:
  template:
    spec:
      containers:
        - name: web
          image: ${image}
${bare ? "" : `          securityContext:
            runAsNonRoot: true
            privileged: ${privileged}
          resources:
            limits:
              cpu: 100m
              memory: 64Mi
`}`;
}

function privilege(file = web, kind = "Deployment") {
  return ["no-k8s-privileged-containers", `${kind}/default/web/web`, file];
}

function assertFindings(base, head, expected) {
  const result = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head);
  assert.deepEqual(result.findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]), expected);
  return result.findings;
}

function folderFacts(dir, files) {
  fs.mkdirSync(dir);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const { files: discovered } = discoverFiles(dir);
  return extractFacts(discovered, { rootDir: dir });
}

function check(t, before, after, expected) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-format-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return assertFindings(folderFacts(path.join(dir, "base"), before),
    folderFacts(path.join(dir, "head"), after), expected);
}

function edit(t, file, before, after, expected) {
  return check(t, { [file]: before }, { [file]: after }, expected);
}

function configMap(value) {
  return `---
apiVersion: v1
kind: ConfigMap
metadata:
  name: web-config
data:
  alerts: ${value}
`;
}

test("Deployment with an existing services annotation", t => {
  edit(t, web, workload({ annotation: true }), workload({ annotation: true, privileged: true }), [privilege()]);
});

test("Deployment beside a ConfigMap whose text contains services", t => {
  const config = configMap("|\n    services:\n      web: nginx");
  edit(t, web, workload() + config, workload({ privileged: true }) + config, [privilege()]);
});

for (const file of ["k8s/swagger-ui.yaml", "k8s/composer-worker.yaml"]) {
  test(`Deployment in ${file}`, t => {
    edit(t, file, workload(), workload({ privileged: true }), [privilege(file)]);
  });
}

for (const value of ["|\n    instance={{ $labels.instance }}", "'instance={{ $labels.instance }}'"]) {
  const style = value.startsWith("|") ? "block scalar" : "quoted value";
  test(`Deployment beside a ConfigMap with an alert template in a ${style}`, t => {
    const config = configMap(value);
    edit(t, web, workload() + config, workload({ privileged: true }) + config, [privilege()]);
  });
}

test("A chart template keeps the Helm skip for templated ConfigMap data", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-chart-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = "chart/templates/web.yaml";
  const facts = folderFacts(path.join(dir, "head"), {
    "chart/Chart.yaml": "apiVersion: v2\nname: web\nversion: 0.1.0\n",
    [file]: workload() + configMap("'{{ $labels.instance }}'")
  });
  assert.deepEqual(facts.skipped.map(skip => [skip.path, skip.reason]), [
    [file, "Helm template: render with `helm template` and scan the output"]
  ]);
});

test("Deployment edit adds both the services annotation and privilege", t => {
  edit(t, web, workload(), workload({ annotation: true, privileged: true }), [privilege()]);
});

test("Git rename compares the old contents under k8s/compose-web.yaml", async () => {
  // Changed-from mode presents the old blob using the rename destination path.
  const file = "k8s/compose-web.yaml";
  const base = await extractFactsWithCache([{ path: file, content: workload() }]);
  const head = await extractFactsWithCache([{ path: file, content: workload({ privileged: true }) }]);
  assertFindings(base, head, [privilege(file)]);
});

test("A new CI pipeline with privileged docker:dind stays silent", t => {
  check(t, {}, { "pipeline.yaml": "services:\n  - name: docker:dind\n    privileged: true\n" }, []);
});

test("A new pipeline with jobs and an image-bearing services map stays silent", t => {
  check(t, {}, {
    "pipeline.yaml": "jobs: []\nservices: {dind: {image: docker:dind, privileged: true}}\n"
  }, []);
});

test("Symfony service classes with ports stay silent", t => {
  check(t, {}, { "config/services.yaml": "services:\n  Logger:\n    ports: ['8080:80']\n" }, []);
});

test("A stack.yml with image and privilege is Compose", t => {
  check(t, {}, { "stack.yml": "services: {web: {image: x, privileged: true}}\n" },
    [["no-privileged-containers", "service:web", "stack.yml"]]);
});

test("Spring profiles with a swagger settings block are not OpenAPI", t => {
  check(t, { "config/application.yaml": "server: {port: 8080}\n---\nspring: {profiles: dev}\n" },
    { "config/application.yaml": "server: {port: 8080}\n---\nspring: {profiles: dev}\nswagger: {enabled: true}\n" }, []);
});

test("A Compose override needs no image or build", t => {
  const file = "compose.override.yaml";
  check(t, {}, { [file]: "services: {web: {privileged: true}}\n" },
    [["no-privileged-containers", "service:web@compose.override.yaml", file]]);
});

test("An arbitrary YAML filename still exposes OpenAPI route removals", t => {
  const file = "contract.yaml";
  const header = "openapi: 3.0.0\nsecurity: [{bearerAuth: []}]\n";
  edit(t, file, header + "paths: {/status: {get: {description: Status}}}\n", header + "paths: {}\n",
    [["no-api-route-removed", "api.route:GET /status", file]]);
});

test("A file that matched Kubernetes before still reports malformed YAML", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-malformed-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const facts = folderFacts(path.join(dir, "head"), { [web]: workload() + "broken: [\n" });
  assert.deepEqual(facts.parseErrors.map(error => [error.file, error.line]), [[web, 1]]);
});

const rollout = overrides => workload({ kind: "Rollout", apiVersion: "argoproj.io/v1alpha1", ...overrides });

test("Privilege added to an existing Argo Rollout is hard", t => {
  const findings = edit(t, web, rollout(), rollout({ privileged: true }), [privilege(web, "Rollout")]);
  assert.equal(findings[0].level, "hard");
});

test("New privileged Rollout", t => {
  check(t, {}, { [web]: rollout({ privileged: true }) }, [privilege(web, "Rollout")]);
});

test("Deployment converted to privileged Rollout", t => {
  edit(t, web, workload(), rollout({ privileged: true }), [privilege(web, "Rollout")]);
});

test("Privileged Knative Service", t => {
  const knative = workload({ kind: "Service", apiVersion: "serving.knative.dev/v1", privileged: true });
  check(t, {}, { [web]: knative }, [privilege(web, "Service")]);
});

test("Argo CronWorkflow without containers stays silent", t => {
  check(t, {}, { [web]: "apiVersion: argoproj.io/v1alpha1\nkind: CronWorkflow\nmetadata: {name: web}\nspec: {schedule: '0 0 * * *'}\n" }, []);
});

test("New Rollout without limits or security context stays silent", t => {
  check(t, {}, { [web]: rollout({ bare: true, image: "registry.example/web:1" }) }, []);
});

test("CRD with containers in its schema stays silent", t => {
  check(t, {}, { [web]: `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.example.com
spec:
  versions:
    - name: v1
      schema:
        openAPIV3Schema:
          properties:
            containers:
              type: array
` }, []);
});

test("Core Service still reports NodePort exposure", t => {
  check(t, {}, { [web]: "apiVersion: v1\nkind: Service\nmetadata: {name: web}\nspec: {type: NodePort}\n" },
    [["no-k8s-service-exposed", "Service/default/web", web]]);
});

test("Deployment still reports missing runAsNonRoot and limits", t => {
  check(t, {}, { [web]: workload({ bare: true }) }, [
    ["no-k8s-run-as-root", "Deployment/default/web/web", web],
    ["k8s-limits-missing-new", "Deployment/default/web/web", web]
  ]);
});

test("Inferred pod specs report explicitly enabled security settings", t => {
  const job = `apiVersion: example.com/v1
kind: JobRunner
metadata: {name: web}
spec:
  jobTargetRef:
    template:
      spec:
        hostNetwork: true
        hostPID: true
        volumes:
          - {name: host, hostPath: {path: /host}}
        containers:
          - name: web
            image: nginx:1
            securityContext:
              runAsUser: 0
              allowPrivilegeEscalation: true
              capabilities: {add: [SYS_ADMIN, NET_BIND_SERVICE]}
`;
  const id = "JobRunner/default/web/web";
  const findings = check(t, {}, { [web]: job }, [
    ["no-k8s-privilege-escalation", id, web],
    ["no-k8s-run-as-root", id, web],
    ["no-k8s-host-network-or-pid", id, web],
    ["no-k8s-host-path-mount", id, web],
    ["no-k8s-capability-added", id, web]
  ]);
  assert.deepEqual(findings.find(f => f.ruleId === "no-k8s-host-network-or-pid").event.type, "k8s.host_network_enabled");
  assert.deepEqual(findings.find(f => f.ruleId === "no-k8s-capability-added").event.after, "SYS_ADMIN");
});

test("Inferred job template reports explicitly set privilege", t => {
  const content = `apiVersion: example.com/v1
kind: ScheduledTask
metadata: {name: web}
spec:
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: web
              image: nginx:1
              securityContext: {privileged: true, runAsNonRoot: false}
`;
  check(t, {}, { [web]: content }, [privilege(web, "ScheduledTask")]);
});

test("Kubernetes is discovered from parsed flow-style keys", t => {
  const pod = privileged => `{"apiVersion": v1, "kind": Pod, metadata: {name: web}, spec: {containers: [{name: web, image: nginx, securityContext: {privileged: ${privileged}, runAsNonRoot: true}}]}}`;
  edit(t, web, pod(false), pod(true), [privilege(web, "Pod")]);
});

test("A build-only service in an arbitrary YAML filename is Compose", t => {
  const file = "stack.yaml";
  check(t, {}, { [file]: "services: {web: {build: ., privileged: true}}\n" },
    [["no-privileged-containers", "service:web", file]]);
});

test("A real Helm expression still skips a file with literal Secret data", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-helm-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const secret = configMap("'{{ $labels.instance }}'").replace("kind: ConfigMap", "kind: Secret");
  const facts = folderFacts(path.join(dir, "head"), {
    [web]: workload().replace("image: nginx:1", 'image: "{{ .Values.image }}"') + secret
  });
  assert.deepEqual(facts.skipped.map(skip => [skip.path, skip.reason]), [
    [web, "Helm template: render with `helm template` and scan the output"]
  ]);
});

test("Existing inferred pod specs can remove limits and change registry silently", t => {
  edit(t, web, rollout(), rollout({ bare: true, image: "registry.example/web:2" }), []);
});
