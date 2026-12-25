import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules } from "../tools/rules.mjs";

const CLI = path.resolve("tools/cli.mjs");

function sqlFindings(baseSql, headSql, extraHeadFiles = {}) {
  const baseFiles = [{ path: "migrations/001.sql", content: baseSql }];
  const headFiles = [
    ...baseFiles,
    { path: "migrations/002.sql", content: headSql },
    ...Object.entries(extraHeadFiles).map(([p, content]) => ({ path: p, content }))
  ];
  const base = extractFacts(baseFiles);
  const head = extractFacts(headFiles);
  return evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head).findings;
}

function deleteAllFindings(sql) {
  const base = extractFacts([{ path: "migrations/001.sql", content: "CREATE TABLE users (id INT PRIMARY KEY);" }]);
  const head = extractFacts([
    { path: "migrations/001.sql", content: "CREATE TABLE users (id INT PRIMARY KEY);" },
    { path: "migrations/002.sql", content: sql }
  ]);
  return diffFacts(base, head).events.filter(e => e.type === "sql.delete_all");
}

function notNullFindings(updateSql, tableDef = "CREATE TABLE users (id INT PRIMARY KEY, email TEXT, active BOOLEAN);") {
  return sqlFindings(
    tableDef,
    `${updateSql}\nALTER TABLE users ALTER COLUMN email SET NOT NULL;`
  ).filter(f => f.ruleId === "sql-not-null-without-default");
}

function apiFindings(baseDoc, headDoc) {
  const base = extractFacts([{ path: "openapi.json", content: JSON.stringify(baseDoc) }]);
  const head = extractFacts([{ path: "openapi.json", content: JSON.stringify(headDoc) }]);
  return evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head)
    .findings.filter(f => f.ruleId === "no-api-param-required-added");
}

function openApiSpec({ pathParams = null, opParams = null, queryIdRequired = undefined } = {}) {
  const op = {};
  const parameters = [];
  if (queryIdRequired !== undefined) {
    parameters.push({ name: "id", in: "query", required: queryIdRequired, schema: { type: "string" } });
  }
  const allOpParams = [...parameters, ...(opParams || [])];
  if (allOpParams.length > 0) op.parameters = allOpParams;
  const pathItem = { get: op };
  if (pathParams) pathItem.parameters = pathParams;
  return {
    openapi: "3.0.0",
    info: { title: "API", version: "1" },
    paths: { "/users/{id}": pathItem }
  };
}

function pathParam(extra = {}) {
  return { name: "id", in: "path", required: true, schema: { type: "string" }, ...extra };
}

function cliCheck(baseFiles, headFiles) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "silent-passes-base-"));
  const tmpHead = fs.mkdtempSync(path.join(os.tmpdir(), "silent-passes-head-"));
  try {
    for (const [root, files] of [[tmpBase, baseFiles], [tmpHead, headFiles]]) {
      for (const [rel, content] of Object.entries(files)) {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      }
    }
    const r = spawnSync(process.execPath, [CLI, "check", tmpBase, tmpHead, "--json"], { encoding: "utf8" });
    assert.ok(r.stdout, `check produced no stdout: ${r.stderr}`);
    return { parsed: JSON.parse(r.stdout), status: r.status };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(tmpHead, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. DELETE FROM without its own WHERE
// ---------------------------------------------------------------------------

for (const [label, sql] of [
  ["a string in RETURNING", "DELETE FROM users RETURNING 'WHERE';"],
  ["a quoted name in RETURNING", 'DELETE FROM users RETURNING "WHERE";'],
  ["a line comment", "DELETE FROM users -- WHERE\n;"],
  ["a block comment", "DELETE FROM users /* WHERE */;"],
  ["dollar-quoted text", "DELETE FROM users RETURNING $$WHERE$$;"],
  ["tagged dollar-quoted text", "DELETE FROM users RETURNING $tag$ WHERE $tag$;"],
  ["a subquery in USING", "DELETE FROM users USING (SELECT * FROM other WHERE other.id = users.id) s;"],
  ["a subquery in RETURNING", "DELETE FROM users RETURNING (SELECT id FROM other WHERE other.id = users.id);"],
  ["a WHERE only inside a CTE", "WITH x AS (SELECT id FROM other WHERE id > 0) DELETE FROM users RETURNING 'WHERE';"],
  ["a bare DELETE FROM", "DELETE FROM users;"]
]) {
  test(`DELETE: ${label} is still sql.delete_all`, () => {
    assert.equal(deleteAllFindings(sql).length, 1, sql);
  });
}

for (const [label, sql] of [
  ["its own WHERE", "DELETE FROM users WHERE id = 1;"],
  ["USING with its own WHERE", "DELETE FROM users USING other WHERE other.id = users.id;"],
  ["WHERE CURRENT OF", "DELETE FROM users WHERE CURRENT OF c;"],
  ["CTE with CTE WHERE and DELETE WHERE", "WITH x AS (SELECT id FROM other WHERE id > 0) DELETE FROM users WHERE id IN (SELECT id FROM x);"],
  ["CTE with unquoted DELETE WHERE", "WITH x AS (SELECT id FROM other) DELETE FROM users WHERE users.id IN (SELECT id FROM x);"]
]) {
  test(`DELETE: ${label} stays silent`, () => {
    assert.deepEqual(deleteAllFindings(sql), [], sql);
  });
}

test("DELETE: WHERE quoted as an identifier on the table is not a real WHERE", () => {
  const events = deleteAllFindings('DELETE FROM "where";');
  assert.equal(events.length, 1);
  assert.equal(events[0].entityId, "db.table:where");
});

// ---------------------------------------------------------------------------
// 2. UPDATE backfill
// ---------------------------------------------------------------------------

test("UPDATE: SET email WHERE id = 1 is not a backfill (still warns)", () => {
  const findings = notNullFindings("UPDATE users SET email='x' WHERE id=1;");
  assert.equal(findings.length, 1);
  assert.equal(findings[0].event.entityId, "db.column:users.email");
});

for (const [label, sql] of [
  ["no WHERE", "UPDATE users SET email='x';"],
  ["WHERE email IS NULL", "UPDATE users SET email='x' WHERE email IS NULL;"],
  ["WHERE users.email IS NULL", "UPDATE users SET email='x' WHERE users.email IS NULL;"],
  ["quoted column", 'UPDATE users SET email=\'x\' WHERE "email" IS NULL;'],
  ["bracketed column", "UPDATE users SET email='x' WHERE [email] IS NULL;"],
  ["OR with other conditions", "UPDATE users SET email='x' WHERE email IS NULL OR active;"],
  ["OR with other column first", "UPDATE users SET email='x' WHERE active OR email IS NULL;"],
  ["COALESCE with no WHERE", "UPDATE users SET email = COALESCE(email, 'x');"],
  ["table alias qualifier", "UPDATE users u SET email='x' WHERE u.email IS NULL;"],
  ["a join: the usual fill from another table", "UPDATE users SET email = a.email FROM accounts a WHERE a.user_id = users.id;"],
  ["IS NULL on another column the same UPDATE fills", "UPDATE users SET active = true, email = 'x' WHERE active IS NULL;"]
]) {
  test(`UPDATE: ${label} is a complete backfill (stays silent)`, () => {
    assert.deepEqual(notNullFindings(sql), [], sql);
  });
}

for (const [label, sql] of [
  ["WHERE email IS NULL AND active", "UPDATE users SET email='x' WHERE email IS NULL AND active;"],
  ["batched WHERE email IS NULL AND id BETWEEN", "UPDATE users SET email='x' WHERE email IS NULL AND id BETWEEN 1 AND 1000;"],
  ["SET email = NULL with no WHERE", "UPDATE users SET email = NULL;"],
  ["SET email = NULL WHERE email IS NULL", "UPDATE users SET email = NULL WHERE email IS NULL;"],
  ["WHERE on another column IS NULL", "UPDATE users SET email='x' WHERE id IS NULL;"],
  ["WHERE email IS NOT NULL", "UPDATE users SET email='x' WHERE email IS NOT NULL;"]
]) {
  test(`UPDATE: ${label} is not a complete backfill (still warns)`, () => {
    assert.equal(notNullFindings(sql).length, 1, sql);
  });
}

// ---------------------------------------------------------------------------
// 3. OpenAPI parameters identified by location and name
// ---------------------------------------------------------------------------

test("OpenAPI: query parameter id becoming required on GET /users/{id} is reported", () => {
  const base = openApiSpec({ pathParams: [pathParam()], queryIdRequired: false });
  const head = openApiSpec({ pathParams: [pathParam()], queryIdRequired: true });
  const findings = apiFindings(base, head);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].event.after, "id");
});

test("OpenAPI: new required query parameter id alongside path id is reported", () => {
  const base = openApiSpec({ pathParams: [pathParam()] });
  const head = openApiSpec({ pathParams: [pathParam()], queryIdRequired: true });
  assert.equal(apiFindings(base, head).length, 1);
});

test("OpenAPI: changing only the path parameter declaration stays silent", () => {
  const base = openApiSpec({ pathParams: [pathParam({ schema: { type: "string" } })] });
  const head = openApiSpec({ pathParams: [pathParam({ schema: { type: "integer" }, description: "changed" })] });
  assert.deepEqual(apiFindings(base, head), []);
});

test("OpenAPI: adding a path parameter declaration is still silent", () => {
  const base = openApiSpec();
  const head = openApiSpec({ pathParams: [pathParam()] });
  assert.deepEqual(apiFindings(base, head), []);
});

test("OpenAPI: operation-level parameter overrides path-level parameter with same location and name", () => {
  // path-level query id is required, operation-level query id is optional => effective optional
  const base = openApiSpec({ pathParams: [pathParam(), { name: "id", in: "query", required: true }] });
  const head = openApiSpec({
    pathParams: [pathParam(), { name: "id", in: "query", required: true }],
    opParams: [{ name: "id", in: "query", required: false }]
  });
  assert.deepEqual(apiFindings(base, head), []);

  // path-level query id is optional, operation-level query id is required => effective required
  const base2 = openApiSpec({ pathParams: [pathParam(), { name: "id", in: "query", required: false }] });
  const head2 = openApiSpec({
    pathParams: [pathParam(), { name: "id", in: "query", required: false }],
    opParams: [{ name: "id", in: "query", required: true }]
  });
  assert.equal(apiFindings(base2, head2).length, 1);
});

test("OpenAPI: an old snapshot without parameter locations still compares without false findings", () => {
  const base = extractFacts([{ path: "openapi.json", content: JSON.stringify(openApiSpec({ pathParams: [pathParam()] })) }]);
  for (const ent of base.entities) {
    if (ent.kind === "api.route") {
      delete ent.attrs.requiredParamKeys;
    }
  }
  const head = extractFacts([{ path: "openapi.json", content: JSON.stringify(openApiSpec({ pathParams: [pathParam({ schema: { type: "integer" } })] })) }]);
  const findings = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head)
    .findings.filter(f => f.ruleId === "no-api-param-required-added");
  assert.deepEqual(findings, []);
});

test("OpenAPI: an old snapshot without locations still detects a genuinely new required parameter", () => {
  const base = extractFacts([{ path: "openapi.json", content: JSON.stringify(openApiSpec({ pathParams: [pathParam()] })) }]);
  for (const ent of base.entities) {
    if (ent.kind === "api.route") {
      delete ent.attrs.requiredParamKeys;
    }
  }
  const headDoc = openApiSpec({ pathParams: [pathParam()] });
  headDoc.paths["/users/{id}"].get.parameters = [{ name: "limit", in: "query", required: true, schema: { type: "string" } }];
  const head = extractFacts([{ path: "openapi.json", content: JSON.stringify(headDoc) }]);
  const findings = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head)
    .findings.filter(f => f.ruleId === "no-api-param-required-added");
  assert.equal(findings.length, 1);
});

// ---------------------------------------------------------------------------
// End-to-end through the CLI
// ---------------------------------------------------------------------------

test("CLI: DELETE FROM users RETURNING 'WHERE' blocks with sql-no-delete-all", () => {
  const base = { "migrations/001.sql": "CREATE TABLE users (id INT PRIMARY KEY);\n" };
  const head = { ...base, "migrations/002.sql": "DELETE FROM users RETURNING 'WHERE';\n" };
  const { parsed, status } = cliCheck(base, head);
  assert.equal(status, 2);
  assert.ok(parsed.findings.some(f => f.ruleId === "sql-no-delete-all"));
});

test("CLI: UPDATE ... WHERE id=1 then SET NOT NULL warns sql-not-null-without-default", () => {
  const base = { "migrations/001.sql": "CREATE TABLE users (id INT PRIMARY KEY, email TEXT);\n" };
  const head = {
    ...base,
    "migrations/002.sql": "UPDATE users SET email='x' WHERE id=1;\nALTER TABLE users ALTER COLUMN email SET NOT NULL;\n"
  };
  const { parsed } = cliCheck(base, head);
  assert.ok(parsed.findings.some(f => f.ruleId === "sql-not-null-without-default"));
});

test("CLI: required query parameter id beside path id reports no-api-param-required-added", () => {
  const base = { "openapi.json": JSON.stringify(openApiSpec({ pathParams: [pathParam()], queryIdRequired: false })) };
  const head = { "openapi.json": JSON.stringify(openApiSpec({ pathParams: [pathParam()], queryIdRequired: true })) };
  const { parsed } = cliCheck(base, head);
  assert.ok(parsed.findings.some(f => f.ruleId === "no-api-param-required-added"));
});
