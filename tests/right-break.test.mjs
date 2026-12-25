import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";

const route = "/orders";
const bodyMessage = "API route 'POST /orders' made its request body required";

function requestBody(required, requiredProperties = []) {
  return {
    ...(required === undefined ? {} : { required }),
    content: { "application/json": { schema: { type: "object", required: requiredProperties } } }
  };
}

function spec(operation, components) {
  return {
    path: "openapi.json",
    content: JSON.stringify({
      openapi: "3.0.0",
      paths: operation ? { [route]: { post: operation } } : {},
      components
    })
  };
}

function apiFacts(operation, components) {
  return extractFacts([spec(operation, components)]);
}

function requestEvents(base, head) {
  return diffFacts(base, head).events
    .filter(event => event.type === "api.request_required_added")
    .map(event => event.message);
}

for (const [name, operation] of [
  ["an explicitly optional inline body", { requestBody: requestBody(false) }],
  ["an inline body with no required flag", { requestBody: requestBody() }],
  ["an operation with no body", {}]
]) {
  test(`OpenAPI reports a required body added to ${name}`, () => {
    assert.deepEqual(
      requestEvents(apiFacts(operation), apiFacts({ requestBody: requestBody(true) })),
      [bodyMessage]
    );
  });
}

test("OpenAPI reports when a referenced component request body becomes required", () => {
  const operation = { requestBody: { $ref: "#/components/requestBodies/Order" } };
  const facts = required => apiFacts(operation, { requestBodies: { Order: requestBody(required) } });
  assert.deepEqual(requestEvents(facts(false), facts(true)), [bodyMessage]);
});

for (const [name, base, head] of [
  ["a new route requires a body", null, { requestBody: requestBody(true) }],
  ["the body was already required", { requestBody: requestBody(true) }, { requestBody: requestBody(true) }],
  ["an operation gains an optional body", {}, { requestBody: requestBody(false) }]
]) {
  test(`OpenAPI reports no new body requirement when ${name}`, () => {
    assert.deepEqual(requestEvents(apiFacts(base), apiFacts(head)), []);
  });
}

test("stored OpenAPI facts missing the body-required field compare safely on either side", () => {
  const legacy = JSON.parse(JSON.stringify(apiFacts({ requestBody: requestBody(true) })));
  const legacyRoute = legacy.entities.find(entity => entity.kind === "api.route");
  legacyRoute.attrs = {
    method: "POST", path: route, operationId: "", tags: [], requiredParams: [],
    requiredParamKeys: [], requestRequired: [], security: false
  };
  const current = apiFacts({ requestBody: requestBody(true) });
  assert.deepEqual(requestEvents(legacy, current), []);
  assert.deepEqual(requestEvents(current, legacy), []);

  const addedProperty = apiFacts({ requestBody: requestBody(true, ["sku"]) });
  assert.deepEqual(requestEvents(legacy, addedProperty), [
    "API route 'POST /orders' added required request body property 'sku'"
  ]);
});

function sqlFacts(setup, change) {
  const baseFiles = [{ path: "migrations/001.sql", content: setup }];
  const base = extractFacts(baseFiles);
  const head = extractFacts([...baseFiles, { path: "migrations/002.sql", content: change }]);
  return { head, events: diffFacts(base, head).events };
}

function dropMessages(events) {
  return events.filter(event => event.type === "sql.drop_table").map(event => event.message);
}

for (const [name, setup, change, messages, remaining] of [
  ["keeps a RESTRICT suffix inside an identifier", "CREATE TABLE forecastrestrict (id int); CREATE TABLE forecast (id int);",
    "DROP TABLE forecastrestrict;", ["Table 'forecastrestrict' was dropped"], ["forecast"]],
  ["keeps a comma inside a quoted identifier", 'CREATE TABLE "archive,2024" (id int); CREATE TABLE archive (id int);',
    'DROP TABLE "archive,2024";', ["Table 'archive,2024' was dropped"], ["archive"]],
  ["strips a separate RESTRICT keyword", "CREATE TABLE forecast (id int);",
    "DROP TABLE forecast RESTRICT;", ["Table 'forecast' was dropped"], []],
  ["handles IF EXISTS, a list and CASCADE", 'CREATE TABLE a (id int); CREATE TABLE "b" (id int);',
    'DROP TABLE IF EXISTS a, "b" CASCADE;', ["Table 'a' was dropped", "Table 'b' was dropped"], []],
  ["handles schema qualification and brackets", "CREATE TABLE sales.forecast (id int); CREATE TABLE [dbo].[monthly] (id int);",
    "DROP TABLE sales.forecast, [dbo].[monthly] CASCADE;", ["Table 'forecast' was dropped", "Table '[monthly]' was dropped"], []],
  ["keeps a comma inside brackets and backticks", "CREATE TABLE [archive,2024] (id int); CREATE TABLE `archive,2025` (id int);",
    "DROP TABLE [archive,2024], `archive,2025` CASCADE;", ["Table '[archive,2024]' was dropped", "Table 'archive,2025' was dropped"], []]
]) {
  test(`DROP TABLE ${name} and replays the correct entities`, () => {
    const { head, events } = sqlFacts(setup, change);
    assert.deepEqual(dropMessages(events), messages);
    assert.deepEqual(head.entities.filter(entity => entity.kind === "db.table").map(entity => entity.name), remaining);
    assert.deepEqual(head.entities.filter(entity => entity.kind === "db.column").map(entity => entity.attrs.table), remaining);
  });
}

for (const kind of ["VIEW", "MATERIALIZED VIEW"]) {
  test(`DROP ${kind} clears replayed views with keyword suffixes and quoted commas`, () => {
    const setup = `CREATE ${kind} viewrestrict AS SELECT 1; CREATE ${kind} "archive,2024" AS SELECT 1;`;
    const change = `DROP ${kind} IF EXISTS viewrestrict, "archive,2024" CASCADE;`;
    assert.deepEqual(sqlFacts(setup, change).events.filter(event => event.type.startsWith("sql.")), []);

    const { events } = sqlFacts(
      `${setup} ${change} CREATE TABLE viewrestrict (id int); CREATE TABLE "archive,2024" (id int);`,
      'DROP TABLE viewrestrict, "archive,2024";'
    );
    assert.deepEqual(dropMessages(events), ["Table 'viewrestrict' was dropped", "Table 'archive,2024' was dropped"]);
  });
}

for (const kind of ["INDEX", "TYPE"]) {
  test(`DROP ${kind} with quoted commas and keyword suffixes stays silent`, () => {
    const { head, events } = sqlFacts(
      'CREATE TABLE tablerestrict (id int); CREATE TABLE "archive,2024" (id int);',
      `DROP ${kind} IF EXISTS tablerestrict, "archive,2024" CASCADE;`
    );
    assert.deepEqual(events.filter(event => event.type.startsWith("sql.")), []);
    assert.deepEqual(head.entities.filter(entity => entity.kind === "db.table").map(entity => entity.name),
      ["tablerestrict", "archive,2024"]);
  });
}

test("TRUNCATE splits only unquoted commas and recognizes identity and behavior clauses", () => {
  const { events } = sqlFacts(
    'CREATE TABLE tablerestrict (id int); CREATE TABLE "archive,2024" (id int);',
    'TRUNCATE TABLE ONLY tablerestrict, "archive,2024", [audit,2024] RESTART IDENTITY CASCADE;'
  );
  assert.deepEqual(events.filter(event => event.type === "sql.truncate").map(event => event.message), [
    "Table 'tablerestrict' was truncated (all rows deleted)",
    "Table 'archive,2024' was truncated (all rows deleted)",
    "Table '[audit,2024]' was truncated (all rows deleted)"
  ]);
});

test("CLI check reports both the required body and the correctly named dropped tables", async t => {
  const root = mkdtempSync(path.resolve("right-break-"));
  t.after(() => rmSync(root, { recursive: true }));
  const base = path.join(root, "base");
  const head = path.join(root, "head");
  const setup = 'CREATE TABLE forecastrestrict (id int); CREATE TABLE "archive,2024" (id int);';
  for (const [dir, required] of [[base, false], [head, true]]) {
    mkdirSync(path.join(dir, "migrations"), { recursive: true });
    writeFileSync(path.join(dir, "openapi.json"), spec({ requestBody: requestBody(required) }).content);
    writeFileSync(path.join(dir, "migrations", "001.sql"), setup);
  }
  writeFileSync(path.join(head, "migrations", "002.sql"), 'DROP TABLE forecastrestrict; DROP TABLE "archive,2024";');

  const worker = new Worker(new URL("../tools/cli.mjs", import.meta.url), {
    argv: ["check", base, head, "--json"],
    execArgv: [],
    stdout: true,
    stderr: true
  });
  let stdout = "";
  let stderr = "";
  worker.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  worker.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    worker.once("exit", resolve);
    worker.once("error", reject);
  });
  assert.equal(exitCode, 2, stderr);
  const report = JSON.parse(stdout);
  assert.equal(report.exitCode, 2);
  assert.deepEqual(report.findings.map(finding => [
    finding.ruleId, finding.level, finding.event.type, finding.message
  ]).sort(), [
    ["no-api-request-required-added", "warn", "api.request_required_added",
      "New required request body property added to API route. - API route 'POST /orders' made its request body required"],
    ["sql-no-drop-table", "soft", "sql.drop_table",
      "Dropping a database table is destructive and breaks running services. - Table 'archive,2024' was dropped"],
    ["sql-no-drop-table", "soft", "sql.drop_table",
      "Dropping a database table is destructive and breaks running services. - Table 'forecastrestrict' was dropped"]
  ]);
});
