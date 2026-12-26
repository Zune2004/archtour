// Archtour policy audit log
// Reads the policy files of a repository from its first-parent git history and reports every
// exception, rule, extends and baseline change with commit, date, author and reason.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

import { runGit } from "./history.mjs";
import { diffPolicy, loadRules, loadExceptionsFile } from "./rules.mjs";
import { parseOverrideComment } from "./override.mjs";

const GUARDRAILS_MARKER = "<!-- archtour-guardrails -->";
const DEFAULT_BOT_LOGIN = "github-actions[bot]";
const MAX_RECORDED_OVERRIDES = 50;
// F8: override records are untrusted input; a hostile timestamp or sha must not reach the report or crash it.
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

const POLICY_PATHS = [
  ".archtour/exceptions.yml",
  ".archtour/exceptions.yaml",
  ".archtour/rules.yml",
  ".archtour/rules.yaml",
  ".archtour/baseline.json"
];

const LOGICAL_FILES = [
  { name: "exceptions", candidates: [".archtour/exceptions.yml", ".archtour/exceptions.yaml"] },
  { name: "rules", candidates: [".archtour/rules.yml", ".archtour/rules.yaml"] },
  { name: "baseline", candidates: [".archtour/baseline.json"] }
];

const LEVEL_SEVERITY = {
  off: 0,
  advisory: 1,
  warn: 2,
  soft: 3,
  hard: 4
};

export class AuditLogError extends Error {
  constructor(message, exitCode = 3) {
    super(message);
    this.name = "AuditLogError";
    this.exitCode = exitCode;
  }
}

function firstLine(text) {
  return String(text == null ? "" : text).split(/\r?\n/)[0].trim();
}

function toIsoUtc(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString();
}

function parseDateArg(value, endOfDay = false) {
  const text = String(value == null ? "" : value);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (
      utc.getUTCFullYear() !== year ||
      utc.getUTCMonth() !== month - 1 ||
      utc.getUTCDate() !== day
    ) {
      return null;
    }
    let time = utc.getTime();
    if (endOfDay) time += 24 * 60 * 60 * 1000 - 1;
    return { time, dateOnly: true };
  }
  const time = Date.parse(text);
  if (Number.isNaN(time)) return null;
  return { time, dateOnly: false };
}

function parseAsOf(value) {
  const text = String(value == null ? "" : value);
  if (!/^(\d{4})-(\d{2})-(\d{2})$/.test(text)) return null;
  const parsed = parseDateArg(text, false);
  if (!parsed) return null;
  return text;
}

function emptyState(name) {
  if (name === "exceptions") return { map: new Map(), list: [] };
  if (name === "rules") return { extends: [], map: new Map() };
  return { map: new Map() };
}

function normalizeOwners(value) {
  if (value == null) return null;
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.map((entry) => String(entry));
  return null;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map((entry) => canonical(entry));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}

// `file:` is part of an exception's identity: dropping or widening it shows as one exception removed and a wider one added.
function exceptionKey(entry) {
  return `${entry.rule} ${entry.target}${typeof entry.file === "string" ? ` file:${entry.file}` : ""}`;
}

function parseExceptionsContent(content) {
  let doc;
  try {
    doc = YAML.parse(content, { merge: true, logLevel: "error" });
  } catch (err) {
    return { error: `Failed to parse YAML: ${firstLine(err && err.message).slice(0, 200)}` };
  }

  let entries;
  if (doc == null) entries = [];
  else if (Array.isArray(doc)) entries = doc;
  else if (typeof doc === "object" && Array.isArray(doc.exceptions)) entries = doc.exceptions;
  else return { error: 'exceptions must be a list or an object with an "exceptions" list' };

  const map = new Map();
  const list = [];
  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { error: "exception entry must be an object" };
    }
    if (typeof item.rule !== "string" || typeof item.target !== "string") {
      return { error: "exception entry needs a rule and a target" };
    }
    const key = exceptionKey(item);
    const value = {
      reason: item.reason === undefined ? null : item.reason,
      owner: item.owner === undefined ? null : item.owner,
      expires: item.expires === undefined ? null : item.expires
    };
    map.set(key, value);
    list.push({ rule: item.rule, target: item.target, ...(typeof item.file === "string" ? { file: item.file } : {}), ...value });
  }
  return { value: { map, list } };
}

function parseRulesContent(content) {
  let doc;
  try {
    doc = YAML.parse(content, { merge: true, logLevel: "error" });
  } catch (err) {
    return { error: `Failed to parse YAML: ${firstLine(err && err.message).slice(0, 200)}` };
  }

  if (doc == null) doc = {};
  if (typeof doc !== "object" || Array.isArray(doc)) {
    return { error: "rules file must be an object" };
  }

  let extendsList = [];
  if (doc.extends != null) {
    if (typeof doc.extends === "string") {
      extendsList = [doc.extends];
    } else if (Array.isArray(doc.extends) && doc.extends.every((entry) => typeof entry === "string")) {
      extendsList = [...doc.extends];
    } else {
      return { error: '"extends" must be a string or a list of strings' };
    }
  }

  let rules = [];
  if (doc.rules != null) {
    if (!Array.isArray(doc.rules)) return { error: '"rules" must be a list' };
    rules = doc.rules;
  }

  const map = new Map();
  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule) || typeof rule.id !== "string" || !rule.id) {
      return { error: 'rule entry must be an object with an "id"' };
    }
    map.set(rule.id, {
      level: rule.level === undefined ? null : rule.level,
      enforce_from: rule.enforce_from === undefined ? null : rule.enforce_from,
      owners: normalizeOwners(rule.owners),
      adjustable: rule.adjustable === undefined ? null : rule.adjustable,
      where: rule.where === undefined ? null : rule.where
    });
  }

  return { value: { extends: extendsList, map } };
}

function parseBaselineContent(content) {
  let doc;
  try {
    doc = JSON.parse(content);
  } catch (err) {
    return { error: `Failed to parse JSON: ${firstLine(err && err.message).slice(0, 200)}` };
  }
  if (doc == null) doc = {};
  if (typeof doc !== "object" || Array.isArray(doc)) {
    return { error: "baseline must be a JSON object of rule counts" };
  }
  const data = (doc && typeof doc === "object" && !Array.isArray(doc) && doc.rules && typeof doc.rules === "object" && !Array.isArray(doc.rules))
    ? doc.rules
    : doc;
  const map = new Map();
  for (const [key, value] of Object.entries(data)) {
    if (key === "archtourVersion") continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { error: `baseline count for "${key}" must be a number` };
    }
    map.set(key, value);
  }
  return { value: { map } };
}

function parseFor(name, content) {
  if (name === "exceptions") return parseExceptionsContent(content);
  if (name === "rules") return parseRulesContent(content);
  return parseBaselineContent(content);
}

function sortedUnionKeys(beforeMap, afterMap) {
  return [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
}

function ruleSnapshot(state) {
  return {
    level: state.level,
    enforce_from: state.enforce_from,
    owners: state.owners,
    adjustable: state.adjustable
  };
}

function diffExceptions(before, after) {
  const events = [];
  for (const key of sortedUnionKeys(before.map, after.map)) {
    const oldValue = before.map.get(key);
    const newValue = after.map.get(key);
    if (!oldValue && newValue) {
      events.push({ kind: "exception-added", key, after: { ...newValue }, weakened: true });
      continue;
    }
    if (oldValue && !newValue) {
      events.push({ kind: "exception-removed", key, before: { ...oldValue }, weakened: false });
      continue;
    }
    if (!oldValue || !newValue) continue;
    const beforeFields = {};
    const afterFields = {};
    for (const field of ["reason", "owner", "expires"]) {
      if (oldValue[field] !== newValue[field]) {
        beforeFields[field] = oldValue[field];
        afterFields[field] = newValue[field];
      }
    }
    if (Object.keys(beforeFields).length === 0) continue;
    let weakened = false;
    if (oldValue.expires !== newValue.expires) {
      if (oldValue.expires == null) {
        weakened = false;
      } else if (newValue.expires == null) {
        weakened = true;
      } else if (String(newValue.expires) > String(oldValue.expires)) {
        weakened = true;
      }
    }
    events.push({ kind: "exception-changed", key, before: beforeFields, after: afterFields, weakened });
  }
  return events;
}

function diffRules(before, after) {
  const events = [];

  if (JSON.stringify(before.extends) !== JSON.stringify(after.extends)) {
    const removed = before.extends.some((entry) => !after.extends.includes(entry));
    events.push({
      kind: "extends-changed",
      key: "extends",
      before: [...before.extends],
      after: [...after.extends],
      weakened: removed
    });
  }

  for (const id of sortedUnionKeys(before.map, after.map)) {
    const oldRule = before.map.get(id);
    const newRule = after.map.get(id);
    if (!oldRule && newRule) {
      events.push({ kind: "rule-added", key: id, after: ruleSnapshot(newRule), weakened: false });
      continue;
    }
    if (oldRule && !newRule) {
      events.push({ kind: "rule-removed", key: id, before: ruleSnapshot(oldRule), weakened: true });
      continue;
    }
    if (!oldRule || !newRule) continue;

    const beforeFields = {};
    const afterFields = {};
    let weakening = false;

    if (oldRule.level !== newRule.level) {
      beforeFields.level = oldRule.level;
      afterFields.level = newRule.level;
      if ((LEVEL_SEVERITY[newRule.level] ?? 0) < (LEVEL_SEVERITY[oldRule.level] ?? 0)) weakening = true;
    }

    if (oldRule.enforce_from !== newRule.enforce_from) {
      beforeFields.enforce_from = oldRule.enforce_from;
      afterFields.enforce_from = newRule.enforce_from;
      if (oldRule.enforce_from == null && newRule.enforce_from != null) {
        weakening = true;
      } else if (
        oldRule.enforce_from != null &&
        newRule.enforce_from != null &&
        String(newRule.enforce_from) > String(oldRule.enforce_from)
      ) {
        weakening = true;
      }
    }

    if (oldRule.adjustable !== newRule.adjustable) {
      beforeFields.adjustable = oldRule.adjustable;
      afterFields.adjustable = newRule.adjustable;
      if (oldRule.adjustable === false && newRule.adjustable === true) weakening = true;
    }

    if (canonicalJson(oldRule.where) !== canonicalJson(newRule.where)) {
      beforeFields.where = oldRule.where;
      afterFields.where = newRule.where;
    }

    if (JSON.stringify(oldRule.owners) !== JSON.stringify(newRule.owners)) {
      beforeFields.owners = oldRule.owners;
      afterFields.owners = newRule.owners;
    }

    if (Object.keys(beforeFields).length === 0) continue;

    let weakened;
    if (weakening) {
      weakened = true;
    } else if (
      beforeFields.level !== undefined ||
      beforeFields.enforce_from !== undefined ||
      beforeFields.adjustable !== undefined
    ) {
      weakened = false;
    } else {
      weakened = null;
    }

    events.push({ kind: "rule-changed", key: id, before: beforeFields, after: afterFields, weakened });
  }

  return events;
}

function diffBaseline(before, after) {
  const events = [];
  for (const key of sortedUnionKeys(before.map, after.map)) {
    const oldCount = before.map.get(key) ?? 0;
    const newCount = after.map.get(key) ?? 0;
    if (newCount > oldCount) {
      events.push({ kind: "baseline-raised", key, before: oldCount, after: newCount, weakened: true });
    } else if (newCount < oldCount) {
      events.push({ kind: "baseline-lowered", key, before: oldCount, after: newCount, weakened: false });
    }
  }
  return events;
}

function diffFor(name, before, after) {
  if (name === "exceptions") return diffExceptions(before, after);
  if (name === "rules") return diffRules(before, after);
  return diffBaseline(before, after);
}

function makeEvent(commit, kind, file, key, weakened, before, after, message) {
  const event = {
    date: toIsoUtc(commit.date),
    commit: commit.sha,
    author: commit.author,
    email: commit.email,
    subject: commit.subject,
    kind,
    file,
    key,
    weakened
  };
  if (before !== undefined) event.before = before;
  if (after !== undefined) event.after = after;
  if (message !== undefined) event.message = message;
  return event;
}

function parseLog(output, prefix = "") {
  const commits = [];
  const tokens = String(output || "").split("\0");
  // Orchestrator (T-136b review): with -z, git ends every header field AND every changed file name with NUL:
  // sha\0parents\0date\0author\0email\0subject\0\n.archtour/a.yml\0.archtour/b.yml\0sha\0...
  // The pathspec is ".archtour", so every file name starts with ".archtour/" (the first one after a "\n"); the header
  // fields are read by position, so a subject or name can never be taken for a file or a commit.
  let i = 0;
  while (i < tokens.length) {
    const sha = tokens[i++];
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) continue;
    if (i + 5 > tokens.length) break;
    const parentsField = tokens[i++].trim();
    const parents = parentsField ? parentsField.split(" ") : [];
    const date = tokens[i++];
    const author = tokens[i++];
    const email = tokens[i++];
    const subject = tokens[i++];
    const files = new Set();
    while (i < tokens.length) {
      let name = tokens[i].replace(/^\n/, "");
      // `git log --name-only` prints repository-root-relative paths even when the repo folder is a subfolder;
      // the pathspec and every later read are relative to the audited folder, so strip its prefix here.
      if (prefix) {
        if (!name.startsWith(prefix)) break;
        name = name.slice(prefix.length);
      }
      if (!name.startsWith(".archtour/")) break;
      files.add(name);
      i++;
    }
    commits.push({ sha, parents, date, author, email, subject, files });
  }
  return commits;
}

function statusFor(expires, asOf) {
  if (typeof expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(expires)) return "no-expiry";
  const expiresMs = Date.UTC(
    Number(expires.slice(0, 4)),
    Number(expires.slice(5, 7)) - 1,
    Number(expires.slice(8, 10))
  );
  const asOfMs = Date.UTC(
    Number(asOf.slice(0, 4)),
    Number(asOf.slice(5, 7)) - 1,
    Number(asOf.slice(8, 10))
  );
  const days = Math.round((expiresMs - asOfMs) / (24 * 60 * 60 * 1000));
  if (days < 0) return "expired";
  if (days <= 30) return "expiring";
  return "active";
}

function withinDateRange(dateValue, since, until) {
  const time = Date.parse(dateValue);
  if (Number.isNaN(time)) return true;
  if (since && time < since.time) return false;
  if (until && time > until.time) return false;
  return true;
}

function parsePrCommentsJson(text, fileLabel) {
  const clean = String(text == null ? "" : text).replace(/^\uFEFF/, "").trim();
  if (!clean) {
    throw new AuditLogError(`--pr-comments file "${fileLabel}" is empty or not valid JSON`);
  }

  try {
    const parsed = JSON.parse(clean);
    if (!Array.isArray(parsed)) {
      throw new AuditLogError(`--pr-comments file "${fileLabel}" top-level JSON must be an array`);
    }
    return parsed.every((item) => Array.isArray(item)) ? parsed.flat(1) : parsed;
  } catch (err) {
    if (err instanceof AuditLogError) throw err;
  }

  // `gh api --paginate` without `--slurp` writes consecutive JSON arrays (`[...][...]`).
  const comments = [];
  let pos = 0;
  while (pos < clean.length) {
    while (pos < clean.length && /\s/.test(clean[pos])) pos++;
    if (pos >= clean.length) break;
    if (clean[pos] !== "[") {
      throw new AuditLogError(`--pr-comments file "${fileLabel}" top-level JSON must be an array`);
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = pos; i < clean.length; i++) {
      const ch = clean[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth++;
      } else if (ch === "]") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) {
      throw new AuditLogError(`--pr-comments file "${fileLabel}" contains invalid JSON`);
    }
    let chunk;
    try {
      chunk = JSON.parse(clean.slice(pos, end));
    } catch (err) {
      throw new AuditLogError(`--pr-comments file "${fileLabel}" contains invalid JSON: ${firstLine(err && err.message)}`);
    }
    if (!Array.isArray(chunk)) {
      throw new AuditLogError(`--pr-comments file "${fileLabel}" top-level JSON must be an array`);
    }
    comments.push(...(chunk.every((item) => Array.isArray(item)) ? chunk.flat(1) : chunk));
    pos = end;
  }
  return comments;
}

// Orchestrator (T-135 review): the real record is always the last line `check` writes, so the LAST record line wins;
// text earlier in the report can never stand in for it.
function extractOverrideRecordLine(body) {
  for (const rawLine of body.split(/\r?\n/).reverse()) {
    const trimmed = rawLine.trim();
    if (!/^<!--\s*archtour-overrides\s+v1(?:\s|$)/.test(trimmed)) continue;
    const closed = /^<!--\s*archtour-overrides\s+v1(?:\s+(.*?))?\s*-->$/.exec(trimmed);
    if (!closed) return { error: "malformed archtour-overrides comment" };
    return { payload: (closed[1] || "").trim() };
  }
  return null;
}

function decodeOverrideRecord(payload) {
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) {
    return { error: "invalid base64url payload in PR override record" };
  }
  let jsonText;
  try {
    jsonText = Buffer.from(payload, "base64url").toString("utf8");
  } catch (err) {
    return { error: `failed to decode PR override record: ${firstLine(err && err.message)}` };
  }
  let doc;
  try {
    doc = JSON.parse(jsonText);
  } catch (err) {
    return { error: `failed to parse PR override JSON: ${firstLine(err && err.message).slice(0, 200)}` };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { error: "PR override record must be a JSON object" };
  }
  if (doc.v !== 1) {
    return { error: `unsupported PR override record version: ${doc.v}` };
  }
  if (!Array.isArray(doc.overrides)) {
    return { error: 'PR override record "overrides" must be an array' };
  }
  if (doc.headSha !== undefined && doc.headSha !== null && typeof doc.headSha !== "string") {
    return { error: 'PR override record "headSha" must be a string or null' };
  }
  if (doc.truncated !== undefined && (typeof doc.truncated !== "number" || !Number.isInteger(doc.truncated) || doc.truncated < 0)) {
    return { error: 'PR override record "truncated" must be an integer' };
  }
  for (const entry of doc.overrides) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: "PR override entry must be an object" };
    }
    if (typeof entry.ruleId !== "string" || typeof entry.overriddenBy !== "string" || typeof entry.timestamp !== "string") {
      return { error: "PR override entry is missing required fields" };
    }
  }
  return { value: doc };
}

function extractPrNumber(issueUrl) {
  if (typeof issueUrl !== "string") return null;
  const match = /(\d+)\D*$/.exec(issueUrl);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) ? num : null;
}

function readPrCommentEvents(prCommentsPath, botLogin) {
  let raw;
  try {
    raw = fs.readFileSync(prCommentsPath, "utf8");
  } catch (err) {
    if (err && err.code === "EISDIR") {
      throw new AuditLogError(`--pr-comments path is a directory, expected a file: ${prCommentsPath}`);
    }
    throw new AuditLogError(`cannot read --pr-comments file "${prCommentsPath}": ${firstLine(err && err.message)}`);
  }

  const comments = parsePrCommentsJson(raw, prCommentsPath);
  const events = [];
  const seenOverrides = new Set();

  for (const comment of comments) {
    if (!comment || typeof comment !== "object" || Array.isArray(comment)) continue;
    if (comment.user?.type !== "Bot") continue;
    if (comment.user?.login !== botLogin) continue;
    if (typeof comment.body !== "string" || !comment.body.includes(GUARDRAILS_MARKER)) continue;

    const found = extractOverrideRecordLine(comment.body);
    if (!found) continue;

    const prNum = extractPrNumber(comment.issue_url);
    const subject = prNum !== null ? `PR #${prNum}` : "";
    const commentUrl = typeof comment.html_url === "string" ? comment.html_url : "";
    const commentDate = comment.updated_at || comment.created_at || "";

    if (found.error) {
      events.push(
        makeEvent(
          { date: commentDate, sha: "", author: botLogin, email: "", subject },
          "parse-error",
          "pr-comments",
          commentUrl,
          null,
          undefined,
          undefined,
          found.error
        )
      );
      continue;
    }

    const decoded = decodeOverrideRecord(found.payload);
    if (decoded.error) {
      events.push(
        makeEvent(
          { date: commentDate, sha: "", author: botLogin, email: "", subject },
          "parse-error",
          "pr-comments",
          commentUrl,
          null,
          undefined,
          undefined,
          decoded.error
        )
      );
      continue;
    }

    const record = decoded.value;
    const recordHeadSha = record.headSha || "";
    for (let entryIndex = 0; entryIndex < record.overrides.length; entryIndex++) {
      const entry = record.overrides[entryIndex];
      const entryNumber = entryIndex + 1;
      if (!ISO_TIMESTAMP_RE.test(entry.timestamp)) {
        events.push(
          makeEvent(
            { date: commentDate, sha: "", author: botLogin, email: "", subject },
            "parse-error",
            "pr-comments",
            commentUrl,
            null,
            undefined,
            undefined,
            `override entry ${entryNumber}: timestamp is not an ISO date-time`
          )
        );
        continue;
      }
      const entrySha = entry.sha;
      if (entrySha !== undefined && entrySha !== null && entrySha !== "" &&
          (typeof entrySha !== "string" || !FULL_SHA_RE.test(entrySha))) {
        events.push(
          makeEvent(
            { date: commentDate, sha: "", author: botLogin, email: "", subject },
            "parse-error",
            "pr-comments",
            commentUrl,
            null,
            undefined,
            undefined,
            `override entry ${entryNumber}: sha is not a full commit SHA`
          )
        );
        continue;
      }
      const commit = entry.sha || recordHeadSha || "";
      const entityId = entry.entityId == null ? "" : String(entry.entityId);
      const dedupKey = `${prNum ?? ""}\u0000${entry.ruleId}\u0000${entityId}\u0000${commit}`;
      if (seenOverrides.has(dedupKey)) continue;
      seenOverrides.add(dedupKey);

      events.push(
        makeEvent(
          {
            date: entry.timestamp,
            sha: commit,
            author: entry.overriddenBy,
            email: "",
            subject
          },
          "pr-override",
          "",
          `${entry.ruleId} ${entityId}`,
          true,
          undefined,
          {
            reason: entry.reason == null ? "" : String(entry.reason),
            pr: prNum,
            comment: commentUrl
          }
        )
      );
    }

    if (typeof record.truncated === "number" && record.truncated > record.overrides.length) {
      const fallbackDate = commentDate || record.overrides[0]?.timestamp || "";
      events.push(
        makeEvent(
          {
            date: fallbackDate,
            sha: recordHeadSha,
            author: botLogin,
            email: "",
            subject
          },
          "pr-override-truncated",
          "",
          "",
          null,
          undefined,
          undefined,
          `${record.truncated - record.overrides.length} more overrides not recorded`
        )
      );
    }
  }

  return events;
}

function crossCheckOverrides(events, prCommentsPath) {
  if (!prCommentsPath) return;

  let comments;
  try {
    const raw = fs.readFileSync(prCommentsPath, "utf8");
    comments = parsePrCommentsJson(raw, prCommentsPath);
  } catch {
    return;
  }

  const prOverrideEvents = events.filter((e) => e.kind === "pr-override");

  for (const event of prOverrideEvents) {
    const eventRuleId = event.key.split(" ")[0];
    const eventCommit = event.commit.toLowerCase();
    const eventDate = Date.parse(event.date);
    const eventAuthor = event.author;
    const eventPrNumber = event.after?.pr ?? null;

    let bestMatch = null;
    let bestMatchIsUnedited = false;
    let bestMatchCreatedAt = null;

    for (const comment of comments) {
      if (!comment || typeof comment !== "object" || Array.isArray(comment)) continue;
      if (comment.user?.type !== "User") continue;
      if (comment.user?.login !== eventAuthor) continue;

      const commentPrNumber = extractPrNumber(comment.issue_url);
      if (eventPrNumber !== null && commentPrNumber !== eventPrNumber) continue;

      if (typeof comment.body !== "string") continue;
      const parsed = parseOverrideComment(comment.body);
      if (!parsed) continue;

      const commentRuleIds = parsed.ruleId.split(",").map((r) => r.trim());
      if (!commentRuleIds.includes(eventRuleId)) continue;

      const commentSha = parsed.sha.toLowerCase();
      if (commentSha !== eventCommit) continue;

      const commentCreatedAt = Date.parse(comment.created_at);
      if (Number.isNaN(commentCreatedAt)) continue;
      if (commentCreatedAt > eventDate) continue;

      const isUnedited = comment.created_at === comment.updated_at;
      if (bestMatch === null ||
          (isUnedited && !bestMatchIsUnedited) ||
          (isUnedited === bestMatchIsUnedited && commentCreatedAt < bestMatchCreatedAt)) {
        bestMatch = comment;
        bestMatchIsUnedited = isUnedited;
        bestMatchCreatedAt = commentCreatedAt;
      }
    }

    if (bestMatch) {
      event.after.verified = bestMatchIsUnedited ? "matched" : "edited";
      event.after.approval = typeof bestMatch.html_url === "string" ? bestMatch.html_url : null;
    } else {
      event.after.verified = "no-comment";
      event.after.approval = null;
    }
  }
}

export async function auditLog(repoDir = ".", opts = {}) {
  const dir = path.resolve(repoDir);
  const branch = opts.branch ? String(opts.branch) : "HEAD";
  const maxCommits = opts.maxCommits == null ? 1000 : Number(opts.maxCommits);

  if (!Number.isInteger(maxCommits) || maxCommits < 1) {
    throw new AuditLogError("--max-commits must be a whole number >= 1");
  }

  let since = null;
  if (opts.since != null) {
    since = parseDateArg(opts.since, false);
    if (!since) throw new AuditLogError(`invalid --since date: ${opts.since}`);
  }
  let until = null;
  if (opts.until != null) {
    until = parseDateArg(opts.until, true);
    if (!until) throw new AuditLogError(`invalid --until date: ${opts.until}`);
  }
  const asOf = opts.asOf != null ? parseAsOf(opts.asOf) : new Date().toISOString().slice(0, 10);
  if (!asOf) throw new AuditLogError(`invalid --as-of date: ${opts.asOf}`);

  let prCommentsPath = null;
  if (opts.prComments !== undefined) {
    if (typeof opts.prComments !== "string" || !opts.prComments.trim()) {
      throw new AuditLogError("--pr-comments requires a file path");
    }
    prCommentsPath = path.resolve(opts.prComments);
  }
  let botLogin = DEFAULT_BOT_LOGIN;
  if (opts.botLogin !== undefined) {
    if (typeof opts.botLogin !== "string" || !opts.botLogin.trim()) {
      throw new AuditLogError("--bot-login requires a non-empty login");
    }
    botLogin = opts.botLogin;
  }

  try {
    await runGit(dir, ["rev-parse", "--git-dir"]);
  } catch {
    throw new AuditLogError(`not a git repository: ${repoDir}`);
  }

  if (branch.startsWith("-")) throw new AuditLogError(`unknown branch: ${branch}`);

  let head;
  try {
    head = (await runGit(dir, ["rev-parse", "--verify", `${branch}^{commit}`])).trim();
  } catch {
    throw new AuditLogError(`unknown branch: ${branch}`);
  }

  // When <repoDir> is a subfolder (a monorepo service), git log paths are root-relative but everything this command
  // reads is relative to that folder. Keep the prefix to strip from log paths; `rev-parse --show-prefix` is "" at the root.
  let prefix = "";
  try {
    prefix = (await runGit(dir, ["rev-parse", "--show-prefix"])).trim().replace(/\\/g, "/");
  } catch {
    prefix = "";
  }

  const logArgs = [
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "--no-renames",
    "--name-only",
    "-z",
    "--format=%H%x00%P%x00%cI%x00%an%x00%ae%x00%s",
    branch,
    "--",
    ".archtour"
  ];

  let logOutput;
  try {
    logOutput = await runGit(dir, logArgs);
  } catch (err) {
    throw new AuditLogError(`git log failed: ${firstLine(err && err.message)}`);
  }

  const commits = parseLog(logOutput, prefix)
    .filter((commit) => withinDateRange(commit.date, since, until))
    .slice(0, maxCommits);

  // Check if max-commits was reached (more policy commits exist beyond the limit)
  const totalPolicyCommits = parseLog(logOutput, prefix)
    .filter((commit) => withinDateRange(commit.date, since, until)).length;
  const maxCommitsReached = totalPolicyCommits > maxCommits;

  // Check for shallow clone
  let isShallow = false;
  let oldestCommitSha = null;
  try {
    const shallowCheck = (await runGit(dir, ["rev-parse", "--is-shallow-repository"])).trim();
    isShallow = shallowCheck === "true";
    if (isShallow && commits.length > 0) {
      oldestCommitSha = commits[commits.length - 1].sha.slice(0, 7);
    }
  } catch {}

  const contentCache = new Map();
  async function readAt(ref, filePath) {
    const cacheKey = `${ref}\u0000${filePath}`;
    if (contentCache.has(cacheKey)) return contentCache.get(cacheKey);
    let content = null;
    try {
      // `./` makes the path relative to the audited folder (which may be a monorepo subfolder).
      content = await runGit(dir, ["show", `${ref}:./${filePath}`]);
    } catch {
      content = null;
    }
    contentCache.set(cacheKey, content);
    return content;
  }

  async function readLogical(ref, logical) {
    for (const candidate of logical.candidates) {
      const content = await readAt(ref, candidate);
      if (content !== null) return { path: candidate, content };
    }
    return null;
  }

  async function lastParsedBefore(startRef, logical) {
    let cur = startRef;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const r = await readLogical(cur, logical);
      if (!r) {
        return emptyState(logical.name);
      }
      const parsed = parseFor(logical.name, r.content);
      if (!parsed.error) return parsed.value;
      try {
        cur = (await runGit(dir, ["rev-parse", `${cur}^`])).trim();
      } catch {
        cur = null;
      }
    }
    return emptyState(logical.name);
  }

  const events = [];
  const warnings = [];

  // Shallow clone warning
  if (isShallow && oldestCommitSha) {
    warnings.push(`shallow clone: history before ${oldestCommitSha} is missing; run git fetch --unshallow for a complete log`);
  }

  // Max commits warning
  if (maxCommitsReached) {
    const hidden = totalPolicyCommits - maxCommits;
    warnings.push(`--max-commits ${maxCommits} reached: ${hidden} older policy commits not shown`);
  }

  // F2: a local `extends` that resolves outside .archtour/ is invisible to this git walk; say so once per path.
  {
    const policyRoot = path.resolve(dir, ".archtour");
    const rulesLogical = LOGICAL_FILES.find((logical) => logical.name === "rules");
    const outsideExtends = new Map();
    for (const commit of commits) {
      const rulesRead = await readLogical(commit.sha, rulesLogical);
      if (!rulesRead) continue;
      const parsed = parseRulesContent(rulesRead.content);
      if (parsed.error) continue;
      for (const entry of parsed.value.extends) {
        const literal = String(entry).trim();
        if (!literal || literal.startsWith("archtour:")) continue;
        const resolved = path.resolve(policyRoot, literal);
        const rel = path.relative(policyRoot, resolved);
        const outside = rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);
        if (!outside) continue;
        if (!outsideExtends.has(resolved)) outsideExtends.set(resolved, literal);
      }
    }
    for (const literal of outsideExtends.values()) {
      warnings.push(`extends "${literal}" is outside .archtour/; changes to that file are not in this log`);
    }
  }

  async function writeTree(rev, targetDir) {
    fs.mkdirSync(targetDir, { recursive: true });
    let listing = "";
    try {
      listing = await runGit(dir, ["ls-tree", "-r", "--name-only", rev, "--", ".archtour"]);
    } catch {
      listing = "";
    }
    const files = String(listing || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (let file of files) {
      file = file.replace(/\\/g, "/");
      // Different git versions/builds list ls-tree paths either folder-relative or root-relative; normalise both.
      if (prefix && file.startsWith(prefix)) file = file.slice(prefix.length);
      if (!file.startsWith(".archtour/")) continue;
      const dest = path.join(targetDir, ...file.split("/"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      let content = "";
      try {
        content = await runGit(dir, ["show", `${rev}:./${file}`]);
      } catch {
        content = "";
      }
      fs.writeFileSync(dest, content, "utf8");
    }
  }

  // Track tip file parse errors for warnings
  const tipParseErrors = new Map();

  for (const commit of commits) {
    const parent = commit.parents[0] || null;

    // Build diffPolicy result for this commit by writing both .archtour trees to temp folders.
    let looseningEntries = [];
    let diffPolicyError = null;
    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-policy-log-parent-"));
    const commitDir = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-policy-log-commit-"));
    let parentHasArchtour = false;
    try {
      if (parent) {
        await writeTree(parent, parentDir);
        parentHasArchtour = fs.existsSync(path.join(parentDir, ".archtour"));
      }
      await writeTree(commit.sha, commitDir);
      const dp = diffPolicy(parentDir, commitDir);
      looseningEntries = Array.isArray(dp.loosening) ? dp.loosening : [];
    } catch (err) {
      diffPolicyError = err;
    } finally {
      try { fs.rmSync(parentDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(commitDir, { recursive: true, force: true }); } catch {}
    }

    const policyFilesParse = parentHasArchtour
      ? await (async () => {
          for (const logical of LOGICAL_FILES) {
            for (const ref of [parent, commit.sha]) {
              if (!ref) continue;
              const r = await readLogical(ref, logical);
              if (!r) continue;
              if (parseFor(logical.name, r.content).error) return false;
            }
          }
          return true;
        })()
      : false;

    // F6: once check's own diff can be trusted, weakened is exactly "diffPolicy reports a loosening for this event".
    // The file-level guesses are only a fallback when check cannot read the policy (review-15 F3 keeps its verdict).
    const useLooseningVerdict = parentHasArchtour && policyFilesParse && !diffPolicyError;

    function looseningEntryFor(change) {
      for (const entry of looseningEntries) {
        if (!entry) continue;
        if (change.kind === "exception-added" || change.kind === "exception-changed" || change.kind === "exception-removed") {
          const rule = change.key.split(" ")[0];
          const [, target, file] = /^(.*?)(?: file:(.*))?$/.exec(change.key.split(" ").slice(1).join(" "));
          if (entry.ruleId !== rule) continue;
          if (entry.type !== "exception-added" && entry.type !== "exception-extended") continue;
          const targetMatch = String(entry.description || "").match(/target:\s*"([^"]*)"(?:, file: "([^"]*)")?/);
          if (!targetMatch || targetMatch[1] !== target || targetMatch[2] !== file) continue;
          return entry;
        }
        if (change.kind === "extends-changed") {
          if (entry.type === "extends-changed") return entry;
          continue;
        }
        if (change.kind === "rule-added" || change.kind === "rule-removed" || change.kind === "rule-changed") {
          if (entry.ruleId === change.key && (entry.type === "rule-changed" || entry.type === "rule-removed")) return entry;
          continue;
        }
        if (entry.ruleId === change.key) return entry;
      }
      return null;
    }

    // Loosening entries matched to a printed event; the rest become policy-loosened events.
    const matchedLoosening = new Set();

    let commitHadParseError = false;
    let commitHadEvents = false;

    for (const logical of LOGICAL_FILES) {
      const commitChangedThisFile = logical.candidates.some((candidate) => commit.files.has(candidate));
      if (!commitChangedThisFile) continue;

      const afterRead = await readLogical(commit.sha, logical);
      let afterPath = afterRead ? afterRead.path : null;
      let afterValue = emptyState(logical.name);
      let afterError = null;
      if (afterRead) {
        const parsed = parseFor(logical.name, afterRead.content);
        if (parsed.error) afterError = parsed.error;
        else afterValue = parsed.value;
      }

      let beforeValue = emptyState(logical.name);
      if (parent) {
        beforeValue = await lastParsedBefore(parent, logical);
      }

      if (afterError) {
        commitHadParseError = true;
        events.push(makeEvent(commit, "parse-error", afterPath, "", null, undefined, undefined, afterError));
        continue;
      }

      commitHadEvents = true;

      const beforeReadForFile = parent ? await readLogical(parent, logical) : null;
      const file = afterPath || (beforeReadForFile ? beforeReadForFile.path : null) || logical.candidates[0];
      const changes = diffFor(logical.name, beforeValue, afterValue);
      for (const change of changes) {
        let weakened = change.weakened;
        if (useLooseningVerdict) {
          const entry = looseningEntryFor(change);
          if (entry) {
            weakened = true;
            matchedLoosening.add(entry);
          } else {
            weakened = false;
          }
        }
        events.push(
          makeEvent(commit, change.kind, file, change.key, weakened, change.before, change.after)
        );
      }
    }

    // Add policy-loosened events for loosening entries no printed event accounts for.
    for (const entry of looseningEntries) {
      if (matchedLoosening.has(entry)) continue;
      events.push(
        makeEvent(commit, "policy-loosened", ".archtour/", entry.ruleId, true, undefined, undefined, entry.description)
      );
      commitHadEvents = true;
    }

    // Warning: diffPolicy threw but commit has no parse-error event
    if (diffPolicyError && !commitHadParseError) {
      const shortSha = commit.sha.slice(0, 7);
      // Orchestrator (T-136b review): drop both temp folders (and the separator after them), not only os.tmpdir().
      let reason = String(diffPolicyError.message || diffPolicyError);
      for (const tempDir of [parentDir, commitDir]) reason = reason.split(tempDir + path.sep).join("").split(tempDir).join("");
      reason = reason.replace(/\\/g, "/");
      warnings.push(`${shortSha} .archtour/ is not a valid policy for check (${reason}); weakening for this commit is judged from file changes only`);
    }
  }

  // Check tip file parse errors
  for (const logical of LOGICAL_FILES) {
    const tipRead = await readLogical(head, logical);
    if (tipRead) {
      const parsed = parseFor(logical.name, tipRead.content);
      if (parsed.error) {
        const filePath = tipRead.path;
        if (logical.name === "exceptions") {
          warnings.push(`${filePath} at the branch tip does not parse; current exceptions are unknown`);
        } else {
          warnings.push(`${filePath} at the branch tip does not parse`);
        }
        tipParseErrors.set(logical.name, true);
      }
    }
  }

  let commentsRead = 0;
  let botCommentsWithMarker = 0;
  let recordsDecoded = 0;
  let prCommentEvents = [];

  if (prCommentsPath) {
    const prEvents = readPrCommentEvents(prCommentsPath, botLogin).filter((event) =>
      withinDateRange(event.date, since, until)
    );
    try {
      const raw = fs.readFileSync(prCommentsPath, "utf8");
      const comments = parsePrCommentsJson(raw, prCommentsPath);
      commentsRead = comments.length;
      for (const comment of comments) {
        if (comment.user?.type === "Bot" && comment.user?.login === botLogin) {
          if (typeof comment.body === "string" && comment.body.includes(GUARDRAILS_MARKER)) {
            botCommentsWithMarker++;
            const found = extractOverrideRecordLine(comment.body);
            if (found && !found.error) {
              const decoded = decodeOverrideRecord(found.payload);
              if (!decoded.error) {
                recordsDecoded += decoded.value.overrides?.length || 0;
              }
            }
          }
        }
      }
    } catch {}

    // F9b: zero matching comments (including an empty export) is a likely --bot-login mistake; always warn.
    if (botCommentsWithMarker === 0) {
      const label = typeof opts.prComments === "string" ? opts.prComments : prCommentsPath;
      warnings.push(`no Archtour PR comments from ${botLogin} in ${label} (${commentsRead} comments read); check --bot-login`);
    }

    if (prEvents.length > 0) {
      const prSet = new Set(prEvents);
      events.push(...prEvents);
      events.sort((a, b) => {
        const ta = Date.parse(a.date);
        const tb = Date.parse(b.date);
        const validA = !Number.isNaN(ta);
        const validB = !Number.isNaN(tb);
        if (validA && validB && ta !== tb) return tb - ta;
        if (validA !== validB) return validA ? -1 : 1;
        const aIsPr = prSet.has(a);
        const bIsPr = prSet.has(b);
        if (aIsPr !== bIsPr) return aIsPr ? 1 : -1;
        return 0;
      });

      // Cross-check pr-override events against approver comments
      crossCheckOverrides(events, prCommentsPath);
    }
    prCommentEvents = events.filter((event) => event.kind === "pr-override");
  }

  const tipRead = await readLogical(head, LOGICAL_FILES[0]);
  let tipExceptions = { map: new Map(), list: [] };
  if (tipRead) {
    const parsed = parseExceptionsContent(tipRead.content);
    if (!parsed.error) tipExceptions = parsed.value;
  }

  const addedByKey = new Map();
  for (const event of events) {
    if (event.kind !== "exception-added" && event.kind !== "exception-changed") continue;
    if (addedByKey.has(event.key)) continue;
    addedByKey.set(event.key, {
      commit: event.commit,
      date: event.date,
      author: event.author
    });
  }

  const currentExceptions = tipExceptions.list.map((entry) => {
    const key = exceptionKey(entry);
    return {
      rule: entry.rule,
      target: entry.target,
      ...(entry.file ? { file: entry.file } : {}),
      reason: entry.reason,
      owner: entry.owner,
      expires: entry.expires,
      added: addedByKey.get(key) || null,
      status: statusFor(entry.expires, asOf)
    };
  });

  const byKind = {};
  for (const event of events) byKind[event.kind] = (byKind[event.kind] || 0) + 1;
  const sortedByKind = {};
  for (const kind of Object.keys(byKind).sort()) sortedByKind[kind] = byKind[kind];

  // F3: one result builder for both paths, so --pr-comments can never change byKind or turn null exceptions into [].
  const summary = {
    byKind: sortedByKind,
    weakened: events.filter((event) => event.weakened === true).length
  };
  if (prCommentsPath) {
    summary.prComments = {
      read: commentsRead,
      botComments: botCommentsWithMarker,
      records: recordsDecoded,
      unverified: prCommentEvents.filter((event) => event.after?.verified !== "matched").length
    };
  }

  return {
    repo: dir,
    branch,
    head,
    since: opts.since == null ? null : String(opts.since),
    until: opts.until == null ? null : String(opts.until),
    asOf,
    events,
    current: { exceptions: tipParseErrors.has("exceptions") ? null : currentExceptions },
    summary,
    warnings
  };
}

function displayValue(value) {
  if (value === undefined) return "-";
  return JSON.stringify(value);
}

function escapeControlChars(text) {
  if (typeof text !== "string") text = String(text);
  return text.replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

export function formatAuditLogText(result) {
  const lines = [
    `Repository: ${escapeControlChars(result.repo)}`,
    `Branch: ${escapeControlChars(result.branch)}`,
    `Tip: ${escapeControlChars(result.head)}`,
    `Range: ${escapeControlChars(result.since ?? "-")} .. ${escapeControlChars(result.until ?? "-")}`,
    `As of: ${escapeControlChars(result.asOf)}`,
    ""
  ];
  // Warnings come right after the header, before anything that may be incomplete.
  if (result.warnings && result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings) {
      lines.push(`  - ${escapeControlChars(warning)}`);
    }
    lines.push("");
  }
  lines.push("Events (newest first):");

  if (result.events.length === 0) {
    lines.push("none");
  } else {
    for (const event of result.events) {
      const marker = event.weakened === true ? " [WEAKENED]" : "";
      const unverifiedMarker = event.kind === "pr-override" && event.after?.verified !== "matched" ? " [UNVERIFIED]" : "";
      const message = event.message ? ` (${escapeControlChars(event.message)})` : "";
      const commitShort = event.commit ? escapeControlChars(event.commit.slice(0, 7)) : "-";
      lines.push(
        `${escapeControlChars(event.date)} ${commitShort} ${escapeControlChars(event.author)} ${escapeControlChars(event.kind)} ` +
          `${escapeControlChars(event.key || "-")} ${escapeControlChars(displayValue(event.before))} -> ${escapeControlChars(displayValue(event.after))}${marker}${unverifiedMarker}${message}`
      );
    }
  }

  lines.push("", "Current exceptions:");
  if (result.current.exceptions === null || result.current.exceptions.length === 0) {
    if (result.current.exceptions === null) {
      lines.push("unknown (tip does not parse)");
    } else {
      lines.push("none");
    }
  } else {
    lines.push("RULE | TARGET | REASON | OWNER | EXPIRES | STATUS | ADDED");
    for (const entry of result.current.exceptions) {
      lines.push(
        `${escapeControlChars(entry.rule)} | ${escapeControlChars(entry.target)} | ${escapeControlChars(entry.reason ?? "-")} | ${escapeControlChars(entry.owner ?? "-")} | ` +
          `${escapeControlChars(entry.expires ?? "-")} | ${escapeControlChars(entry.status)} | ${escapeControlChars(entry.added ? entry.added.commit.slice(0, 7) : "-")}`
      );
    }
  }

  const kinds = Object.keys(result.summary.byKind);
  lines.push(
    "",
    `Counts by kind: ${kinds.length === 0 ? "none" : kinds.map((kind) => `${kind}=${result.summary.byKind[kind]}`).join(", ")}`,
    `Weakened events: ${result.summary.weakened}`
  );

  return lines.join("\n");
}

function csvCell(value) {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function formatAuditLogCsv(result) {
  const rows = [
    ["date", "commit", "author", "email", "subject", "kind", "file", "key", "weakened", "before", "after", "message", "verified", "approval"]
  ];
  for (const event of result.events) {
    const verified = event.kind === "pr-override" && event.after?.verified ? event.after.verified : "";
    const approval = event.kind === "pr-override" && event.after?.approval ? event.after.approval : "";
    rows.push([
      event.date,
      event.commit,
      event.author,
      event.email,
      event.subject,
      event.kind,
      event.file,
      event.key,
      event.weakened === null ? "null" : String(event.weakened),
      event.before === undefined ? "" : JSON.stringify(event.before),
      event.after === undefined ? "" : JSON.stringify(event.after),
      event.message === undefined ? "" : event.message,
      verified,
      approval
    ]);
  }
  // Add warning rows (same width as the header).
  if (result.warnings && result.warnings.length > 0) {
    for (const warning of result.warnings) {
      rows.push(["", "", "", "", "", "warning", "", "", "", "", "", warning, "", ""]);
    }
  }
  return rows.map((row) => row.map(csvCell).join(",")).join("\n");
}
