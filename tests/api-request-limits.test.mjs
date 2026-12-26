import test from "node:test";
import assert from "node:assert/strict";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { applyExceptions, evaluateRules, getExitCode } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";

const eventType = "api.request_limit_tightened";
const ruleId = "api-request-limit-tightened";
const json = schema => ({ "application/json": { schema } });
const object = properties => ({ type: "object", properties });
const body = schema => ({ requestBody: { content: json(schema) } });
const document = (operation, rest = {}) => ({
  openapi: "3.1.0", paths: { "/orders": { post: operation } }, ...rest
});
const field = schema => document(body(object({ value: schema })));
const component = (name = "Value") => ({ $ref: "#/components/schemas/" + name });
const components = schemas => ({ components: { schemas } });
const facts = spec => {
  const result = extractFacts([{ path: "openapi.json", content: JSON.stringify(spec) }]);
  assert.deepEqual(result.parseErrors, []);
  return result;
};
function compare(before, after) {
  const base = facts(before);
  const head = facts(after);
  const diff = diffFacts(base, head);
  return {
    events: diff.events.filter(event => event.type === eventType),
    findings: evaluateRules(RECOMMENDED_RULES, diff, base, head).findings
  };
}
const change = (fieldPath, before, after) => ({ fieldPath, before, after });
function assertChanges(before, after, expected) {
  const { events, findings } = compare(before, after);
  const relevant = findings.filter(finding => finding.ruleId === ruleId);
  assert.deepEqual(events.map(({ fieldPath, before, after }) =>
    change(fieldPath, before, after)), expected);
  assert.deepEqual(relevant.map(finding => finding.level), expected.map(() => "warn"));
  assert.equal(getExitCode(relevant), 0);
}

const limits = [
  ["maxLength", 256, 128], ["maximum", 50, 30], ["exclusiveMaximum", 50, 30],
  ["maxItems", 9, 5], ["maxProperties", 9, 5],
  ["minLength", 2, 4], ["minimum", 10, 12], ["exclusiveMinimum", 10, 12],
  ["minItems", 2, 4], ["minProperties", 2, 4]
];
for (const [keyword, oldValue, newValue] of limits) {
  test(keyword + " warns when added or tightened", () => {
    const added = { [keyword]: oldValue };
    const tighter = { [keyword]: newValue };
    assertChanges(field({}), field(added), [change("body.value", { [keyword]: null }, added)]);
    assertChanges(field(added), field(tighter), [change("body.value", added, tighter)]);
  });
  test(keyword + " is quiet when loosened or removed", () => {
    const looser = { [keyword]: oldValue };
    const tighter = { [keyword]: newValue };
    assertChanges(field(tighter), field(looser), []);
    assertChanges(field(tighter), field({}), []);
  });
}

test("zero size minima are no-ops", () => {
  for (const keyword of ["minLength", "minItems", "minProperties"]) {
    assertChanges(field({}), field({ [keyword]: 0 }), []);
  }
});

for (const [bound, exclusive, tighter, looser] of [
  ["maximum", "exclusiveMaximum", 8, 12], ["minimum", "exclusiveMinimum", 12, 8]
]) {
  test("OpenAPI 3.0 boolean " + exclusive + " compares effective bounds", () => {
    const schema = constraints => document(body(object({ value: constraints })), { openapi: "3.0.3" });
    const inclusive = schema({ [bound]: 10, [exclusive]: false });
    const strict = schema({ [bound]: 10, [exclusive]: true });
    assertChanges(inclusive, strict, [change("body.value", { [bound]: 10 }, { [exclusive]: 10 })]);
    assertChanges(strict, schema({ [bound]: tighter, [exclusive]: true }),
      [change("body.value", { [exclusive]: 10 }, { [exclusive]: tighter })]);
    assertChanges(strict, schema({ [bound]: looser, [exclusive]: true }), []);
    assertChanges(strict, inclusive, []);
    assertChanges(schema({}), schema({ [exclusive]: true }), []);
    assertChanges(strict, field({ [exclusive]: 10 }), []);
    assertChanges(strict, schema({ [bound]: tighter }),
      [change("body.value", { [exclusive]: 10 }, { [bound]: tighter })]);
  });
}

for (const [keyword, first, second] of [
  ["format", "email", "uri"]
]) {
  test(keyword + " additions and replacements say changed", () => {
    const initial = { [keyword]: first };
    const replacement = { [keyword]: second };
    assertChanges(field({}), field(initial), [change("body.value", { [keyword]: null }, initial)]);
    assertChanges(field(initial), field(replacement), [change("body.value", initial, replacement)]);
    assertChanges(field(initial), field({}), []);
    assert.equal(compare(field(initial), field(replacement)).events[0].message,
      'POST /orders request field body.value: ' + keyword + ' changed from "' + first +
      '" to "' + second + '". Keep accepting requests that met the previous constraints.');
  });
}

test("a loosened pattern is reported as a possible compatibility change", () => {
  const initial = field({ pattern: "^abc$" });
  const replacement = field({ pattern: "^a" });
  assertChanges(field({}), initial, [change("body.value", { pattern: null }, { pattern: "^abc$" })]);
  assertChanges(initial, replacement, [change("body.value", { pattern: "^abc$" }, { pattern: "^a" })]);
  assertChanges(initial, field({}), []);
  assert.deepEqual(compare(initial, replacement).findings.map(({ level, message }) => ({ level, message })), [{
    level: "warn",
    message: 'POST /orders request field body.value: pattern changed: values that were accepted may now be refused (from "^abc$" to "^a"). Keep accepting requests that met the previous constraints.'
  }]);
});

test("additionalProperties warns only when allowed properties become forbidden", () => {
  for (const allowed of [{}, { additionalProperties: true }, { additionalProperties: { type: "string" } }]) {
    assertChanges(field(allowed), field({ additionalProperties: false }),
      [change("body.value", { additionalProperties: true }, { additionalProperties: false })]);
  }
  assertChanges(field({ additionalProperties: false }), field({ additionalProperties: true }), []);
});

test("enum removal and adding an enum to a free field each have one finding", () => {
  const free = field({});
  const both = field({ enum: ["a", "b"] });
  const narrowed = field({ enum: ["a", "c"] });
  assertChanges(free, both, [change("body.value", { enum: null }, { enum: ["a", "b"] })]);
  assertChanges(both, narrowed, [change("body.value", { enum: ["a", "b"] }, { enum: ["a", "c"] })]);
  assertChanges(field({ enum: ["a"] }), both, []);
  assertChanges(both, field({ enum: ["b", "a"] }), []);
  assertChanges(both, free, []);
});

test("a warning gives operation, field, values and next step, once per field across media", () => {
  const spec = values => {
    const schema = object({ value: values, other: { maxItems: values.maxLength } });
    return document({ requestBody: { content: { ...json(schema), "application/xml": { schema } } } });
  };
  const { findings } = compare(spec({ maxLength: 256 }), spec({ minLength: 4, maxLength: 128 }));
  assert.deepEqual(findings.map(({ ruleId, level, message }) => ({ ruleId, level, message })), [
    {
      ruleId, level: "warn",
      message: "POST /orders request field body.other: maxItems tightened from 256 to 128. Keep accepting requests that met the previous constraints."
    },
    {
      ruleId, level: "warn",
      message: "POST /orders request field body.value: maxLength tightened from 256 to 128; minLength tightened from unset to 4. Keep accepting requests that met the previous constraints."
    }
  ]);
});

test("walks requestBody references, nested properties, items and allOf", () => {
  const spec = maxLength => document({ requestBody: { $ref: "#/components/requestBodies/Order" } }, {
    components: {
      requestBodies: { Order: body(component("Order")).requestBody },
      schemas: {
        Order: object({ rows: { type: "array", items: { allOf: [
          component(), object({ label: { maxLength: 100 } })
        ] } } }),
        Value: object({ label: { maxLength } })
      }
    }
  });
  assertChanges(spec(300), spec(80), [change("body.rows[].label", { maxLength: 100 }, { maxLength: 80 })]);
  assertChanges(spec(300), spec(200), []);
});

test("parameters follow references, overrides and content schemas", () => {
  const spec = (limit, inheritedLimit) => document({}, {
    paths: { "/orders": {
      parameters: [{ name: "q", in: "query", schema: { maxLength: inheritedLimit } }],
      post: { parameters: [
        { $ref: "#/components/parameters/Search" },
        { name: "q", in: "header", content: json(object({ value: component() })) }
      ] }
    } },
    components: {
      parameters: { Search: { name: "q", in: "query", schema: component() } },
      schemas: { Value: { maxLength: limit } }
    }
  });
  assertChanges(spec(20, 10), spec(20, 5), []);
  const { events, findings } = compare(spec(20, 10), spec(12, 5));
  assert.deepEqual(events.map(({ fieldPath, before, after }) => change(fieldPath, before, after)), [
    change("header.q.value", { maxLength: 20 }, { maxLength: 12 })
  ]);
  assert.deepEqual(findings.map(finding => finding.message), [
    "Request schema #/components/schemas/Value (POST /orders): maxLength tightened from 20 to 12. Keep accepting requests that met the previous constraints."
  ]);
});

test("Swagger 2.0 body and non-body parameters participate", () => {
  const spec = n => ({
    swagger: "2.0",
    paths: { "/orders": { post: { parameters: [
      { $ref: "#/parameters/Search" },
      { name: "request", in: "body", schema: { $ref: "#/definitions/Order" } }
    ] } } },
    parameters: { Search: { name: "q", in: "query", type: "array",
      items: { type: "number", maximum: n, exclusiveMaximum: true } } },
    definitions: { Order: object({ value: { type: "string", maxLength: n } }) }
  });
  assertChanges(spec(20), spec(10), [
    change("body.value", { maxLength: 20 }, { maxLength: 10 }),
    change("query.q[]", { exclusiveMaximum: 20 }, { exclusiveMaximum: 10 })
  ]);
});

test("response-only schemas, new operations, new fields and new request schemas are quiet", () => {
  const response = { responses: { 200: { content: json(component()) } } };
  assertChanges(document(response, components({ Value: {} })),
    document(response, components({ Value: { maxLength: 10 } })), []);
  assertChanges(document(body(component()), { ...components({ Value: {} }), paths: {} }),
    document(body(component()), components({ Value: { maxLength: 10 } })), []);
  assertChanges(document(body(object({}))), field({ maxLength: 10 }), []);
  assertChanges(document({}), document(body(component()), components({ Value: { maxLength: 10 } })), []);
  assertChanges(document(body(component()), components({})),
    document(body(component()), components({ Value: { maxLength: 10 } })), []);
  assertChanges(document(body({})),
    document({ requestBody: { content: { ...json({}), "text/plain": { schema: { maxLength: 10 } } } } }), []);
});

test("reordered properties, allOf and enum plus equivalent reference-to-inline moves are quiet", () => {
  const before = document(body(object({
    value: { allOf: [component(), { maxLength: 64, enum: ["b", "a"] }] },
    other: { minimum: 5 }
  })), components({ Value: { maxLength: 32 } }));
  const after = document(body(object({
    other: { minimum: 5 },
    value: { allOf: [{ maxLength: 64, enum: ["a", "b"] }, { maxLength: 32 }] }
  })));
  assertChanges(before, after, []);
  assertChanges(after, before, []);
});

test("cyclic references terminate while reachable constraints are compared", () => {
  const spec = maxLength => document(body(component("Node")), components({
    Node: { allOf: [component("Node"), object({ value: { maxLength }, next: component("Node") })] },
    A: component("B"),
    B: component("A")
  }));
  assertChanges(spec(32), spec(16), [change("body.value", { maxLength: 32 }, { maxLength: 16 })]);
  const alias = maxLength => document(body(component("A")), { components: spec(maxLength).components });
  assertChanges(alias(32), alias(16), []);
});

test("one shared recursive schema folds 500 operations into one finding", () => {
  const spec = maxLength => ({
    openapi: "3.1.0",
    paths: Object.fromEntries(Array.from({ length: 500 }, (_, index) =>
      ["/orders/" + index, { post: body(component()) }])),
    ...components({ Value: object({ value: { maxLength }, next: component() }) })
  });
  const { events, findings } = compare(spec(32), spec(16));
  assert.equal(events.length, 1);
  assert.deepEqual(findings.map(({ ruleId, level, message }) => ({ ruleId, level, message })), [{
    ruleId, level: "warn",
    message: "Request schema #/components/schemas/Value field .value (POST /orders/0, POST /orders/1, POST /orders/2 and 497 more): maxLength tightened from 32 to 16. Keep accepting requests that met the previous constraints."
  }]);
});

test("mutually recursive refs fold repeated paths and keep changed fields and inline findings separate", () => {
  const names = Array.from({ length: 8 }, (_, index) => "S" + index);
  const spec = maxLength => document(body(object({ shared: component("S0"), inline: { maxLength } })), {
    ...components(Object.fromEntries(names.map((name, index) => [name, object({
      ...(index === 4 && { first: { maxLength }, second: { maxLength } }),
      ...(index + 1 < names.length && { next: component(names[index + 1]) }),
      ...(index + 2 < names.length && { skip: component(names[index + 2]) }),
      ...(index > 0 && { back: component(names[index - 1]) })
    })])))
  });
  const { findings } = compare(spec(32), spec(16));
  const detail = ": maxLength tightened from 32 to 16. Keep accepting requests that met the previous constraints.";
  assert.deepEqual(findings.map(finding => finding.message).sort(), [
    "POST /orders request field body.inline" + detail,
    "Request schema #/components/schemas/S4 field .first (POST /orders)" + detail,
    "Request schema #/components/schemas/S4 field .second (POST /orders)" + detail
  ]);
});

test("grouped request findings still honor operation filters and scoped exceptions", () => {
  const spec = maxLength => document({}, {
    paths: { "/first": { post: body(component()) }, "/second": { post: body(component()) } },
    ...components({ Value: { maxLength } })
  });
  const base = facts(spec(32));
  const head = facts(spec(16));
  const diff = diffFacts(base, head);
  const rule = RECOMMENDED_RULES.find(rule => rule.id === ruleId);
  const filtered = evaluateRules([{ ...rule, where: { name: "POST /second" } }], diff, base, head).findings;
  assert.deepEqual(filtered.map(finding => finding.message), [
    "Request schema #/components/schemas/Value (POST /first, POST /second): maxLength tightened from 32 to 16. Keep accepting requests that met the previous constraints."
  ]);

  const { findings } = evaluateRules([rule], diff, base, head);
  const exception = target => ({ rule: ruleId, target, fileGlob: "openapi.json" });
  applyExceptions(findings, [exception("POST /first")]);
  assert.deepEqual(findings.map(finding => Boolean(finding.excepted)), [false]);
  applyExceptions(findings, [exception("POST /first"), exception("POST /second")]);
  assert.deepEqual(findings.map(finding => Boolean(finding.excepted)), [true]);
});

test("fields with identical changes stay separate findings", () => {
  const spec = maxLength => document(body(object({ value: { maxLength }, Value: { maxLength } })));
  assertChanges(spec(32), spec(16), [
    change("body.Value", { maxLength: 32 }, { maxLength: 16 }),
    change("body.value", { maxLength: 32 }, { maxLength: 16 })
  ]);
});

test("different named schemas at the same request path stay separate across media types", () => {
  const spec = maxLength => document({ requestBody: { content: {
    ...json(component("Value")),
    "application/xml": { schema: component("Other") }
  } } }, components({ Value: { maxLength }, Other: { maxLength } }));
  const { findings } = compare(spec(32), spec(16));
  const detail = " (POST /orders): maxLength tightened from 32 to 16. Keep accepting requests that met the previous constraints.";
  assert.deepEqual(findings.map(finding => finding.message), [
    "Request schema #/components/schemas/Value" + detail,
    "Request schema #/components/schemas/Other" + detail
  ]);
});

test("OpenAPI 3.1 applies schema keywords next to a reference", () => {
  const spec = maxLength => document(body(object({ value: { ...component(), maxLength } })),
    components({ Value: { maxLength: 50 } }));
  assertChanges(spec(80), spec(32), [change("body.value", { maxLength: 50 }, { maxLength: 32 })]);
});

test("a changed file with capped walks warns once and still compares shallow fields", { timeout: 20_000 }, () => {
  const names = Array.from({ length: 30 }, (_, index) => "S" + index);
  const spec = (maxLength, description) => document({}, {
    info: { description },
    paths: { "/orders": { post: body(component("S0")), put: body(component("S0")) } },
    ...components(Object.fromEntries(names.map(name => [name,
      object({ ...(name === "S0" && { text: { type: "string", maxLength } }),
        ...Object.fromEntries(names.map(other => [other, component(other)])) })])))
  });
  const truncated = { ruleId: "api-request-limit-comparison-incomplete", level: "warn",
    message: "The request body in 'openapi.json' was too large to compare fully (1,000-field limit). Review request constraints in this file manually." };
  const warnings = (before, after) => compare(before, after).findings.map(({ ruleId, level, message }) =>
    ({ ruleId, level, message }));
  assert.deepEqual(warnings(spec(32), spec(16)).sort((a, b) => a.ruleId.localeCompare(b.ruleId)), [
    truncated, { ruleId, level: "warn",
      message: "Request schema #/components/schemas/S0 field .text (POST /orders, PUT /orders): maxLength tightened from 32 to 16. Keep accepting requests that met the previous constraints." }
  ]);
  assert.deepEqual(warnings(spec(32, "old"), spec(32, "new")), [truncated]);
  assert.deepEqual(warnings(spec(32), spec(32)), []);
  const belowCap = count => document(body(object(Object.fromEntries(
    Array.from({ length: 999 }, (_, index) => ["p" + index, { description: String(count) }])))));
  assert.deepEqual(warnings(belowCap(1), belowCap(2)), []);
});

test("type, oneOf, nullable, multipleOf and uniqueItems are outside request limit coverage", () => {
  for (const [before, after] of [
    [{ type: ["string", "number"] }, { type: "string" }],
    [{ oneOf: [{ type: "string" }, { type: "number" }] }, { oneOf: [{ type: "string" }] }],
    [{ nullable: true }, {}],
    [{ multipleOf: 2 }, { multipleOf: 4 }],
    [{ uniqueItems: false }, { uniqueItems: true }]
  ]) assertChanges(field(before), field(after), []);
});
