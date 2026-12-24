import test from "node:test";
import assert from "node:assert/strict";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { extractFactsWithCache, isCodeMigrationCandidate } from "../tools/changed.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";

const composeFile = "compose.yml";
const file = (path, content) => ({ path, content });

function compose(body) {
  const head = extractFacts([file(composeFile, "services:\n  web:\n    image: nginx\n" + body)]);
  const base = extractFacts([]);
  const diff = diffFacts(base, head);
  const findings = evaluateRules(RECOMMENDED_RULES, diff, base, head).findings;
  return { attrs: head.entities.find(e => e.id === "service:web").attrs, findings };
}

const findingRows = findings => findings.map(f => [f.ruleId, f.event?.entityId, f.source?.file]);

test("Compose resolves nested defaults in network mode and short-form ports", () => {
  const { attrs, findings } = compose(
    '    network_mode: "${A:-${B:-host}}"\n' +
    '    ports: ["${IP:-${DEFAULT_IP:-127.0.0.1}}:${PORT:-8080}:80/udp"]\n'
  );
  assert.deepEqual(findingRows(findings), [["no-host-network", "service:web", composeFile]]);
  assert.deepEqual(attrs.ports, [{
    host: "8080", hostIp: "127.0.0.1", container: "80", protocol: "udp", published: true, bindAll: false
  }]);
});

test("Compose $$ yields a literal dollar without evaluating the escaped variable", () => {
  const { attrs, findings } = compose(
    '    privileged: "$${PRIV}"\n' +
    '    volumes: ["/var/$$LOG:/logs"]\n' +
    '    cap_add: ["$$CAP", "${CAP:-NET_ADMIN}"]\n'
  );
  assert.equal(attrs.privileged, false);
  assert.deepEqual(attrs.hostMounts, ["/var/$LOG"]);
  assert.deepEqual(attrs.capAdd, ["$CAP", "NET_ADMIN"]);
  assert.deepEqual(findingRows(findings), []);
});

test("Compose required variables keep field-specific unresolved behavior", () => {
  const { attrs, findings } = compose(
    '    privileged: "${PRIV:?true}"\n' +
    '    network_mode: "${NET:?host}"\n' +
    '    volumes: ["${SRC:?/var/run/docker.sock}:/sock"]\n' +
    '    ports: [{host_ip: "${IP:?127.0.0.1}", published: "${PORT:-8080}", target: 80}]\n'
  );
  assert.equal(attrs.networkModeHost, false);
  assert.deepEqual(attrs.hostMounts, []);
  assert.deepEqual(attrs.ports, [{
    host: "8080", hostIp: "0.0.0.0", container: "80", protocol: "tcp", published: true, bindAll: true
  }]);
  assert.deepEqual(findingRows(findings).sort(), [
    ["no-all-interfaces-port-binding", "service:web", composeFile],
    ["no-privileged-containers", "service:web", composeFile]
  ]);
});

test("Compose alternative values are empty when variables are absent", () => {
  const { attrs, findings } = compose(
    '    privileged: "${PRIV:+true}"\n' +
    '    network_mode: "${NET:+host}"\n' +
    '    cap_add: ["${CAP:+NET_ADMIN}"]\n' +
    '    ports: ["${PORT:+8080}:80"]\n' +
    '    volumes: ["/var/cache${SUFFIX:+/docker.sock}:/cache"]\n'
  );
  assert.equal(attrs.networkModeHost, false);
  assert.equal(attrs.privileged, false);
  assert.deepEqual(attrs.capAdd, []);
  assert.deepEqual(attrs.hostMounts, ["/var/cache"]);
  assert.equal(attrs.ports[0].published, false);
  assert.deepEqual(findingRows(findings), []);
});

test("Compose resolves map-form volume sources and targets", () => {
  const { attrs, findings } = compose(
    '    volumes:\n' +
    '      - {type: bind, source: "${SRC-/var/log}", target: /logs}\n' +
    '      - {type: bind, source: "${SOCK:-/var/run/docker.sock}", target: /sock}\n' +
    '      - {type: bind, source: /var/cache, target: "${DEST:-/var/run/docker.sock}"}\n' +
    '      - {type: bind, source: "$UNKNOWN", target: /other}\n'
  );
  assert.deepEqual(attrs.hostMounts, ["/var/log", "/var/run/docker.sock", "/var/cache"]);
  assert.deepEqual(findingRows(findings), [["no-docker-socket-mount", "service:web", composeFile]]);
  const targetOnly = compose('    volumes: [{type: bind, source: /var/cache, target: "${DEST:-/var/run/docker.sock}"}]\n');
  assert.deepEqual(findingRows(targetOnly.findings), [["no-docker-socket-mount", "service:web", composeFile]]);
});

test("Compose short forms can default to a whole binding or mount", () => {
  const { attrs, findings } = compose(
    '    ports: ["${BINDING:-[::]:8080:80/udp}"]\n' +
    '    volumes: ["${MOUNT:-/var/$$LOG:/logs}"]\n'
  );
  assert.deepEqual(attrs.ports, [{
    host: "8080", hostIp: "::", container: "80", protocol: "udp", published: true, bindAll: true
  }]);
  assert.deepEqual(attrs.hostMounts, ["/var/$LOG"]);
  assert.deepEqual(findingRows(findings), [["no-all-interfaces-port-binding", "service:web", composeFile]]);
});

test("A broken GraphQL file hides schema removals and leaves an independent removal visible", () => {
  const schema = file("schema/query.graphql", "type Query { item: Item }");
  const item = file("schema/item.graphql", "type Item { id: ID }");
  const service = file("schema/compose.yml", "services:\n  web:\n    image: nginx\n");
  const base = extractFacts([schema, item, service]);
  const head = extractFacts([schema, file(item.path, "type Item {")]);
  assert.deepEqual(diffFacts(base, head).events.map(e => [e.type, e.entityId, e.source?.file]), [
    ["parse.error_head", "file:schema/item.graphql", item.path],
    ["entity.removed", "service:web", service.path]
  ]);
});

test("An unreadable GraphQL file does not turn into a removed type", async () => {
  const schema = file("schema/query.graphql", "type Query { item: Item }");
  const item = file("schema/item.graphql", "type Item { id: ID }");
  const base = await extractFactsWithCache([schema, item]);
  const head = await extractFactsWithCache([schema, { path: item.path, error: "Cannot read schema" }]);
  assert.deepEqual(diffFacts(base, head).events.map(e => [e.type, e.entityId, e.source?.file]), [
    ["parse.error_head", `file:${item.path}`, item.path]
  ]);
});

test("A broken middle SQL migration does not report its history or columns as removed", async () => {
  const first = file("db/migrations/001_create.sql", "CREATE TABLE users (id INT);");
  const middle = file("db/migrations/002_email.sql", "ALTER TABLE users ADD COLUMN email TEXT;");
  const last = file("db/migrations/003_name.sql", "ALTER TABLE users ALTER COLUMN email SET DEFAULT '';");
  const base = await extractFactsWithCache([first, middle, last]);
  const head = await extractFactsWithCache([first, { path: middle.path, error: "Cannot read migration" }, last]);
  assert.deepEqual(diffFacts(base, head).events.map(e => [e.type, e.entityId, e.source?.file]), [
    ["parse.error_head", `file:${middle.path}`, middle.path]
  ]);
});

test("A broken SQL migration leaves explicit drops and other migration deletions visible", async () => {
  const first = file("db/migrations/001_create.sql", "CREATE TABLE users (id INT, email TEXT);");
  const middle = file("db/migrations/002_name.sql", "ALTER TABLE users ADD COLUMN name TEXT;");
  const last = file("db/migrations/003_logs.sql", "CREATE TABLE logs (id INT);");
  const drop = file("db/migrations/004_drop.sql", "ALTER TABLE users DROP COLUMN email;");
  const base = await extractFactsWithCache([first, middle, last]);
  const newTable = file("db/migrations/005_roles.sql", "CREATE TABLE roles (id INT);");
  const head = await extractFactsWithCache([first, { path: middle.path, error: "Cannot read migration" }, drop, newTable]);
  const diff = diffFacts(base, head);
  const events = diff.events.filter(e => e.type.startsWith("sql."));
  assert.deepEqual(events.map(e => [e.type, e.entityId, e.source?.file]), [
    ["sql.migration_edited", `sql.migration:${last.path}`, last.path],
    ["sql.drop_column", "db.column:users.email", drop.path]
  ]);
});

test("Code migration notices require a versioned file or parent, or a migration-language folder", () => {
  const candidates = [
    "internal/controller/migration/controller.go",
    "db/migrations/utils/services.ts",
    "scripts/migrations/backfill-x.ts",
    "db/migrations/20261113164712_x.ts",
    "db/migrate/20240101_x.rb",
    "migration/20241209_x/migration.ts",
    "flyway/V12__add_table.java",
    "app/migrate/create_users.rb",
    "app/migrations/create_users.py",
    "app/migrate/create_users.php",
    "app/create_users.rb",
    "src/3d/scene.ts",
    "scripts/2024-report.py",
    "api/v2.ts"
  ];
  assert.deepEqual(candidates.filter(isCodeMigrationCandidate), candidates.slice(3, 10));
});

test("Compose one-letter named volumes with a mode are not Windows paths", () => {
  const mounts = volume => extractFacts([{ path: "compose.yml", content: `services:\n  web:\n    image: alpine\n    volumes:\n      - '${volume}'\n` }])
    .entities.find(e => e.kind === "service").attrs.hostMounts;
  assert.deepEqual(mounts("x:/y:ro"), []);
  assert.deepEqual(mounts("x:/y"), []);
  assert.deepEqual(mounts("C:/data:/data:ro"), ["C:/data"]);
  assert.deepEqual(mounts("${SRC:-C:\\data}:/data"), ["C:\\data"]);
});
