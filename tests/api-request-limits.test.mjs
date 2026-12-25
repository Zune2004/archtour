import test from "node:test";
import assert from "node:assert/strict";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { evaluateRules, getExitCode } from "../tools/rules.mjs";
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
  ["pattern", "^a", "b$"], ["format", "email", "uri"]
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
  assertChanges(spec(20, 10), spec(12, 5), [
    change("header.q.value", { maxLength: 20 }, { maxLength: 12 }),
    change("query.q", { maxLength: 20 }, { maxLength: 12 })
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

test("one shared recursive schema yields one warning per affected operation for 500 operations", () => {
  const spec = maxLength => ({
    openapi: "3.1.0",
    paths: Object.fromEntries(Array.from({ length: 500 }, (_, index) =>
      ["/orders/" + index, { post: body(component()) }])),
    ...components({ Value: object({ value: { maxLength }, next: component() }) })
  });
  const { events, findings } = compare(spec(32), spec(16));
  assert.equal(findings.filter(finding => finding.ruleId === ruleId).length, 500);
  assert.deepEqual(events.map(({ entityId, fieldPath, before, after }) => [entityId, fieldPath, before, after]),
    Array.from({ length: 500 }, (_, index) =>
      ["api.route:POST /orders/" + index, "body.value", { maxLength: 32 }, { maxLength: 16 }]));
});

test("fields with identical changes stay separate findings", () => {
  const spec = maxLength => document(body(object({ value: { maxLength }, Value: { maxLength } })));
  assertChanges(spec(32), spec(16), [
    change("body.Value", { maxLength: 32 }, { maxLength: 16 }),
    change("body.value", { maxLength: 32 }, { maxLength: 16 })
  ]);
});

test("OpenAPI 3.1 applies schema keywords next to a reference", () => {
  const spec = maxLength => document(body(object({ value: { ...component(), maxLength } })),
    components({ Value: { maxLength: 50 } }));
  assertChanges(spec(80), spec(32), [change("body.value", { maxLength: 50 }, { maxLength: 32 })]);
});

test("schemas that all refer to each other stay fast and still compare the shallow fields", { timeout: 20_000 }, () => {
  const names = Array.from({ length: 30 }, (_, index) => "S" + index);
  const spec = maxLength => document(body(component("S0")), components(Object.fromEntries(names.map(name => [name,
    object({ ...(name === "S0" && { text: { type: "string", maxLength } }), ...Object.fromEntries(names.map(other => [other, component(other)])) })]))));
  assert.ok(compare(spec(32), spec(16)).events.some(event => event.fieldPath === "body.text"));
});
