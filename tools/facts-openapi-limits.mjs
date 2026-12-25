const SIZE_LIMITS = [
  ["maxItems", true], ["maxLength", true], ["maxProperties", true],
  ["minItems", false], ["minLength", false], ["minProperties", false]
];
const NUMBER_LIMITS = [
  ["maximum", "exclusiveMaximum", true], ["minimum", "exclusiveMinimum", false]
];
const TEXT_LIMITS = ["format", "pattern"];
// ponytail: schemas that refer to each other have exponentially many field paths. Shallow fields come first and the
// rest is not compared; a field missing on one side is never reported. Compare per named schema if this proves too low.
const MAX_FIELDS = 1000;

function tighter(value, previous, upper) {
  return previous === undefined || (upper ? value < previous : value > previous);
}

function tighterBound(bound, previous, upper) {
  return tighter(bound.value, previous?.value, upper) ||
    (bound.value === previous.value && bound.exclusive && !previous.exclusive);
}

function enumValue(value) {
  if (Array.isArray(value)) return value.map(enumValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, enumValue(value[key])]));
  }
  return value;
}

function addConstraints(limits, schema, modern) {
  for (const [key, upper] of SIZE_LIMITS) {
    const value = schema[key];
    if (Number.isInteger(value) && value >= 0 && (upper || value > 0) &&
        tighter(value, limits[key], upper)) limits[key] = value;
  }
  for (const [key, exclusive, upper] of NUMBER_LIMITS) {
    const bounds = [];
    if (Number.isFinite(schema[key])) {
      bounds.push({ value: schema[key], exclusive: !modern && schema[exclusive] === true });
    }
    if (Number.isFinite(schema[exclusive])) {
      bounds.push({ value: schema[exclusive], exclusive: true });
    }
    for (const bound of bounds) {
      if (tighterBound(bound, limits[key], upper)) limits[key] = bound;
    }
  }
  for (const key of TEXT_LIMITS) {
    if (typeof schema[key] === "string") {
      const values = limits[key] ??= [];
      if (!values.includes(schema[key])) values.push(schema[key]);
    }
  }
  if (schema.additionalProperties === false) limits.additionalProperties = false;
  if (Array.isArray(schema.enum)) {
    const values = new Map(schema.enum.map(value => {
      const normalized = enumValue(value);
      return [JSON.stringify(normalized), normalized];
    }));
    limits.enum = limits.enum
      ? limits.enum.filter(value => values.has(JSON.stringify(value)))
      : [...values.keys()].sort().map(key => values.get(key));
  }
}

function propertyPath(name) {
  return /^[A-Za-z_][\w-]*$/.test(name) ? "." + name : "[" + JSON.stringify(name) + "]";
}

export function createRequestLimitCollector(doc, resolveRef, resolvePointer) {
  const swagger = doc.swagger === "2.0";
  const modern = /^3\.[1-9]\d*\./.test(doc.openapi);
  const cache = new WeakMap();

  function collect(root) {
    const fields = {};
    const queue = [[[root], "", new Set()]];
    for (let i = 0; i < queue.length && i < MAX_FIELDS; i++) collectField(...queue[i], fields, queue);
    return fields;
  }

  function collectField(schemas, path, active, fields, queue) {
    // allOf and reference siblings contribute jointly to the same field and its children.
    const pending = [...schemas];
    const seen = new Set();
    const children = new Map();
    const limits = {};
    let exists = false;
    while (pending.length) {
      const schema = pending.pop();
      if (typeof schema === "boolean") {
        exists = true;
        continue;
      }
      if (!schema || typeof schema !== "object" || seen.has(schema) || active.has(schema)) continue;
      seen.add(schema);
      if (Object.hasOwn(schema, "$ref")) {
        pending.push(resolvePointer(doc, schema.$ref));
        if (!modern || Object.keys(schema).length === 1) continue;
      }
      exists = true;
      addConstraints(limits, schema, modern);
      if (Array.isArray(schema.allOf)) {
        for (const member of schema.allOf) pending.push(member);
      }
      for (const [name, property] of Object.entries(schema.properties || {})) {
        const key = propertyPath(name);
        if (!children.has(key)) children.set(key, []);
        children.get(key).push(property);
      }
      if (schema.items !== undefined) {
        if (!children.has("[]")) children.set("[]", []);
        children.get("[]").push(schema.items);
      }
    }
    if (!exists) return;
    for (const key of TEXT_LIMITS) limits[key]?.sort();
    fields[path] = limits;
    const above = new Set([...active, ...seen]);
    for (const [key, definitions] of children) queue.push([definitions, path + key, above]);
  }

  function fieldsFor(raw) {
    // Reuse the normalized field tree when many operations refer to the same schema.
    const schema = resolveRef(doc, raw, modern);
    if (schema == null) return null;
    if (typeof schema !== "object") return typeof schema === "boolean" ? { "": {} } : null;
    if (!cache.has(schema)) {
      cache.set(schema, collect(schema));
    }
    return cache.get(schema);
  }

  return function requestLimits(requestBody, parameters) {
    const variants = [];
    function add(prefix, media, schema) {
      const fields = fieldsFor(schema);
      if (fields && Object.hasOwn(fields, "")) variants.push([prefix, media, fields]);
    }
    function addContent(prefix, content) {
      for (const [media, entry] of Object.entries(content || {})) add(prefix, media, entry?.schema);
    }

    addContent("body", requestBody?.content);
    for (const { name, in: location, parameter } of parameters) {
      const prefix = location === "body" ? "body" : (location || "parameter") + propertyPath(name);
      addContent(prefix, parameter.content);
      const schema = parameter.schema ?? (swagger && location !== "body" ? parameter : undefined);
      add(prefix, "", schema);
    }
    return variants;
  };
}

function compareLimits(before, after) {
  const changes = [];
  const add = (key, oldValue, newValue, oldKey = key) => changes.push([oldKey, oldValue, key, newValue]);
  for (const [key, upper] of SIZE_LIMITS) {
    if (after[key] !== undefined && tighter(after[key], before[key], upper)) {
      add(key, before[key] ?? null, after[key]);
    }
  }
  for (const [key, exclusive, upper] of NUMBER_LIMITS) {
    if (after[key] && tighterBound(after[key], before[key], upper)) {
      const newKey = after[key].exclusive ? exclusive : key;
      const oldKey = before[key] ? (before[key].exclusive ? exclusive : key) : newKey;
      add(newKey, before[key]?.value ?? null, after[key].value, oldKey);
    }
  }
  for (const key of TEXT_LIMITS) {
    const previous = before[key] || [];
    const next = after[key] || [];
    const display = values => values.length > 1 ? values : values[0] ?? null;
    if (next.some(value => !previous.includes(value))) add(key, display(previous), display(next));
  }
  if (before.additionalProperties !== false && after.additionalProperties === false) {
    add("additionalProperties", true, false);
  }
  if (after.enum) {
    const values = new Set(after.enum.map(value => JSON.stringify(value)));
    if (!before.enum || before.enum.some(value => !values.has(JSON.stringify(value)))) {
      add("enum", before.enum ?? null, after.enum);
    }
  }
  return changes;
}

function describeChanges(changes) {
  const display = value => value === null ? "unset" : JSON.stringify(value);
  return changes.map(([oldKey, oldValue, newKey, newValue]) => {
    const verb = TEXT_LIMITS.includes(newKey) ? "changed" : "tightened";
    const former = oldKey === newKey ? display(oldValue) : oldKey + " " + display(oldValue);
    return newKey + " " + verb + " from " + former + " to " + display(newValue);
  }).join("; ");
}

function changedFields(oldFields, fields, cache) {
  if (!cache.has(oldFields)) cache.set(oldFields, new WeakMap());
  const byHead = cache.get(oldFields);
  if (!byHead.has(fields)) {
    const changed = [];
    for (const [suffix, limits] of Object.entries(fields)) {
      if (!Object.hasOwn(oldFields, suffix)) continue;
      const changes = compareLimits(oldFields[suffix], limits);
      if (changes.length) changed.push([suffix, changes]);
    }
    byHead.set(fields, changed);
  }
  return byHead.get(fields);
}

export function diffRequestLimits(base, head, entityId, source, events, cache) {
  const previous = new Map((base.attrs?.requestLimits || []).map(([prefix, media, fields]) =>
    [JSON.stringify([prefix, media]), fields]));
  const byField = new Map();
  for (const [prefix, media, fields] of head.attrs?.requestLimits || []) {
    const oldFields = previous.get(JSON.stringify([prefix, media]));
    if (!oldFields) continue;
    for (const [suffix, changes] of changedFields(oldFields, fields, cache)) {
      const fieldPath = prefix + suffix;
      if (!byField.has(fieldPath)) byField.set(fieldPath, []);
      byField.get(fieldPath).push([media || "parameter schema", changes]);
    }
  }

  for (const fieldPath of [...byField.keys()].sort()) {
    const variants = byField.get(fieldPath).sort(([a], [b]) => a.localeCompare(b));
    const first = variants[0][1];
    const uniform = variants.every(([, changes]) => JSON.stringify(changes) === JSON.stringify(first));
    const side = (key, value) => {
      const values = changes => Object.fromEntries(changes.map(change => [change[key], change[value]]));
      return uniform ? values(first) : Object.fromEntries(variants.map(([media, changes]) => [media, values(changes)]));
    };
    const detail = uniform ? describeChanges(first) : variants.map(([media, changes]) =>
      media + " (" + describeChanges(changes) + ")").join("; ");
    events.push({
      type: "api.request_limit_tightened",
      kind: "api.route",
      entityId,
      source,
      fieldPath,
      before: side(0, 1),
      after: side(2, 3),
      message: head.name + " request field " + fieldPath + ": " + detail +
        ". Keep accepting requests that met the previous constraints."
    });
  }
}
