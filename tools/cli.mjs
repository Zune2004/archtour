#!/usr/bin/env node
// Archtour: architecture guardrails for pull requests.
//
//   archtour check [<base> <head>] [--changed-from <ref>] [--state <dir>] [options]
//   archtour baseline [<dir>] [-o <file>]
//   archtour audit-history [<repoDir>] [--max-commits <n>] [--since <date>]
//   archtour facts [<dir>|<file>] [--json]
//   archtour changes <baseDir> <headDir> [--json]
//   archtour scan [<dir>] [-o out.json]
//
// Everything runs offline. The diagram toolkit that used to ship here is now a separate project.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanRepo, discoverFiles } from "./scan.mjs";
import { extractFacts } from "./facts.mjs";
import { diffFacts } from "./facts-diff.mjs";
import { isInsideGitRepo, getChangedFacts, getBaseStateFacts, resolveBasePolicy } from "./changed.mjs";
import { FactsCache } from "./facts-cache.mjs";
import {
  loadRules,
  evaluateRules,
  formatMarkdownReport,
  formatJobLogLines,
  getExitCode,
  extractStateEvents,
  loadExceptionsFile,
  applyExceptions,
  applyOverrides,
  diffPolicy,
  sortByReportLevel,
  matchGlob
} from "./rules.mjs";
import { auditHistory } from "./history.mjs";
import { auditLog, formatAuditLogText, formatAuditLogCsv } from "./policy-log.mjs";
import { setSettings } from "./settings.mjs";
import { helmAvailable, loadHelmConfig } from "./helm-render.mjs";
import { loadImportedFindings, SUPPORTED_TOOLS, LINTER_CONFIG_FILES } from "./import.mjs";

// ---------------------------------------------------------------- helpers

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// A PR needs a human when a file it changes is a database or API contract source (as the facts already classify it),
// when it changes the Archtour policy (.archtour/), or when it has a blocking finding, overridden or not.
// It is information only: it never changes the verdict or the exit code.
const NEEDS_HUMAN_DB_KINDS = new Set(["Database"]);
const NEEDS_HUMAN_API_KINDS = new Set(["API", "GraphQL", "Protobuf"]);

function computeNeedsHuman(changedPaths = [], baseFacts = {}, headFacts = {}, findings = [], importArgs = []) {
  const kindOf = new Map();
  for (const src of [...(baseFacts.sources || []), ...(headFacts.sources || [])]) {
    if (src && src.path && src.kind) kindOf.set(src.path.split(String.fromCharCode(92)).join("/"), src.kind);
  }
  const unread = new Map();
  for (const facts of [baseFacts, headFacts]) {
    for (const record of [...(facts.skipped || []), ...(facts.parseErrors || []), ...(facts.errors || []).filter(e => e.skipped)]) {
      const name = record.path || record.file;
      const reason = record.reason || record.message || record.error;
      if (!name || !reason) continue;
      const file = name.split(String.fromCharCode(92)).join("/");
      unread.set(file, reason); // the head's reason wins
    }
  }
  const importedTools = new Set();
  for (const imp of importArgs || []) {
    const colonIdx = String(imp).indexOf(":");
    if (colonIdx > 0) {
      const tool = String(imp).slice(0, colonIdx);
      if (SUPPORTED_TOOLS.includes(tool)) importedTools.add(tool);
    }
  }
  const reasons = [];
  for (const raw of changedPaths) {
    const file = String(raw).split(String.fromCharCode(92)).join("/");
    const baseName = path.basename(file);
    let isLinterConfig = false;
    for (const tool of importedTools) {
      if ((LINTER_CONFIG_FILES[tool] || []).includes(baseName)) { isLinterConfig = true; break; }
    }
    if (isLinterConfig) {
      reasons.push(`linter config change: ${file}`);
    } else if (file === ".archtour" || file.startsWith(".archtour/")) reasons.push(`Archtour policy change: ${file}`);
    // A PR that edits CI can switch this very check off.
    else if (file.startsWith(".github/workflows/") || file.startsWith(".github/actions/")) reasons.push(`CI workflow change: ${file}`);
    else {
      if (unread.has(file)) reasons.push(`not read: ${file} (${unread.get(file)})`);
      if (NEEDS_HUMAN_DB_KINDS.has(kindOf.get(file))) reasons.push(`database change: ${file}`);
      else if (NEEDS_HUMAN_API_KINDS.has(kindOf.get(file))) reasons.push(`API contract change: ${file}`);
    }
  }
  for (const f of findings) {
    if (!f.excepted && (f.level === "hard" || f.level === "soft")) reasons.push(`blocking finding: ${f.ruleId}`);
  }
  const unique = [...new Set(reasons)];
  return { value: unique.length > 0, reasons: unique };
}

function importedWhereMatches(finding, where) {
  if (!where || typeof where !== "object") return true;
  const tool = String(finding.ruleId).split("/")[0];
  const values = {
    level: finding.level,
    file: finding.source?.file,
    source: finding.source?.file,
    line: finding.source?.line !== undefined ? String(finding.source.line) : undefined,
    ruleId: finding.ruleId,
    id: finding.ruleId,
    entity: finding.entity ?? finding.event?.entityId,
    tool,
    message: finding.message
  };
  for (const [key, pattern] of Object.entries(where)) {
    if (!(key in values)) return false;
    const value = values[key];
    const patterns = Array.isArray(pattern) ? pattern : [pattern];
    const matched = patterns.some((p) => {
      if (typeof p === "string" && p.startsWith("!")) {
        return value === undefined || !matchGlob(value, p.slice(1));
      }
      return value !== undefined && matchGlob(value, p);
    });
    if (!matched) return false;
  }
  return true;
}

function applyImportedRule(findings, rule, now) {
  const todayStr = now ? new Date(now).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  for (const f of findings) {
    if (!importedWhereMatches(f, rule.where)) continue;
    if (rule.level !== undefined) f.level = rule.level;
    if (rule.owners !== undefined) f.owners = Array.isArray(rule.owners) ? [...rule.owners] : (rule.owners ? [rule.owners] : []);
    // Custom message: combine rule message with tool's original message like built-in rules do
    if (rule.message !== undefined) {
      const toolMessage = f.message;
      f.message = toolMessage && rule.message !== toolMessage ? `${rule.message} - ${toolMessage}` : rule.message;
    }
    if (rule.docs !== undefined) f.docs = rule.docs;
    if (rule.adjustable !== undefined) f.adjustable = rule.adjustable;
    // Apply enforce_from like built-in rules do
    if (rule.enforce_from && (f.level === "soft" || f.level === "hard")) {
      if (todayStr < rule.enforce_from) {
        const originalLevel = f.level;
        f.level = "warn";
        f.message = `${f.message} (becomes ${originalLevel} on ${rule.enforce_from})`;
      }
    }
  }
}

function applyImportedRuleConfig(findings, rules, now) {
  const explicitRules = new Map();
  const wildcardRules = new Map();
  for (const rule of rules) {
    const tool = rule.id.split("/")[0];
    if (SUPPORTED_TOOLS.includes(tool) && rule.id === `${tool}/*`) {
      wildcardRules.set(tool, rule);
    } else if (SUPPORTED_TOOLS.some(t => rule.id.startsWith(`${t}/`))) {
      explicitRules.set(rule.id, rule);
    }
  }

  // Explicit ids win over the tool wildcard, even when the explicit rule's `where` does not match.
  for (const [id, rule] of explicitRules) {
    applyImportedRule(findings.filter((f) => f.ruleId === id), rule, now);
  }
  for (const f of findings) {
    if (explicitRules.has(f.ruleId)) continue;
    const wildcardRule = wildcardRules.get(String(f.ruleId).split("/")[0]);
    if (wildcardRule) applyImportedRule([f], wildcardRule, now);
  }
}

// Files under <dir>/.archtour/, relative to <dir> (the policy folder is not part of file discovery).
function listPolicyFiles(dir) {
  const root = path.join(dir, ".archtour");
  const out = [];
  const walk = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const relPath = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(abs, e.name), relPath);
      else if (e.isFile()) out.push(relPath);
    }
  };
  walk(root, ".archtour");
  return out;
}

// <base> <head> folder mode: the paths (relative) whose content differs between the two folders, or that exist on
// only one side.
function changedBetweenDirs(baseDir, headDir, relPaths) {
  const read = (dir, rel) => {
    try {
      const parts = rel.split("/");
      for (const [i, part] of parts.entries()) {
        dir = path.join(dir, part);
        const stat = fs.lstatSync(dir);
        if (stat.isSymbolicLink()) return ["link", Buffer.from(fs.readlinkSync(dir))];
        if (i === parts.length - 1 && stat.isFile()) return ["file", fs.readFileSync(dir)];
      }
      return ["other", null];
    } catch (err) {
      return [err.code === "ENOENT" || err.code === "ENOTDIR" ? "missing" : "unreadable", null];
    }
  };
  const changed = [];
  for (const rel of new Set(relPaths)) {
    const [typeA, a] = read(baseDir, rel);
    const [typeB, b] = read(headDir, rel);
    if (typeA !== typeB || typeA === "unreadable" || (a && !a.equals(b))) changed.push(rel);
  }
  return changed;
}

function die(msg, code = 1) {
  if (process.env.ARCHTOUR_DEBUG === "1") {
    console.error(new Error(msg));
    process.exit(code);
  }
  const formatted = msg.startsWith("archtour: ") ? msg : `archtour: ${msg}`;
  console.error(formatted);
  process.exit(code);
}

// The findings that --brief, --only and --limit/--offset list: the active ones (not overridden or excepted, like the
// verdict counts and the markdown sections), in the normal report order. Without these flags --json keeps every
// finding exactly as before. Never sorts or changes `findings` itself.
function getOutputFindings(findings, opts) {
  const agentMode = opts.brief || opts.only !== undefined || opts.limit !== undefined || opts.offset !== undefined;
  if (!agentMode) return { outputFindings: findings, totalMatched: findings.length, showingLine: null };
  let filtered = sortByReportLevel(findings.filter(f => !f.overridden && !f.excepted));
  if (opts.only !== undefined) {
    const levels = String(opts.only).split(",").map(s => s.trim()).filter(Boolean);
    filtered = filtered.filter(f => levels.includes(f.level));
  }
  const totalMatched = filtered.length;
  const offset = opts.offset || 0;
  const limit = opts.limit;
  let paginated = filtered;
  if (offset > 0) {
    paginated = paginated.slice(offset);
  }
  if (limit !== undefined && limit > 0) {
    paginated = paginated.slice(0, limit);
  }
  let showingLine = null;
  if (limit !== undefined || offset > 0) {
    const start = offset + 1;
    const end = Math.min(offset + (limit || totalMatched), totalMatched);
    if (start > totalMatched) {
      showingLine = `showing 0 of ${totalMatched}`;
    } else {
      // "next" only while more findings remain after this page.
      showingLine = end < totalMatched
        ? `showing ${start}-${end} of ${totalMatched}; next: --offset ${end}`
        : `showing ${start}-${end} of ${totalMatched}`;
    }
  }
  return { outputFindings: paginated, totalMatched, showingLine };
}

function formatBriefReport(findings, verdict, exitCode, summary, showingLine, baselineAdvisory) {
  const lines = [];
  for (const f of findings) {
    const level = f.level;
    const ruleId = f.ruleId;
    const entity = f.event?.entityId || "unknown";
    let fileLine = "unknown";
    if (f.source?.file) {
      fileLine = f.source.file;
      if (f.source?.line !== undefined && f.source?.line !== null) {
        fileLine += `:${f.source.line}`;
      }
    }
    lines.push(`${level} ${ruleId} ${entity} ${fileLine}`);
  }
  if (baselineAdvisory) lines.push(baselineAdvisory);
  if (showingLine) {
    lines.push(showingLine);
  }
  lines.push(`verdict: ${verdict} (exit ${exitCode}): ${summary.hard} hard, ${summary.soft} soft, ${summary.warn} warn, ${summary.advisory} advisory`);
  return lines.join("\n");
}

function ensureDir(dirPath) {
  if (!dirPath || dirPath === "." || dirPath === "") return;
  if (!fs.existsSync(dirPath)) {
    try {
      fs.mkdirSync(dirPath, { recursive: true });
    } catch (err) {
      die(`cannot create output directory "${dirPath}": ${err.message}`);
    }
  }
}

function normalizePath(p) {
  if (!p) return "";
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    try {
      const dir = fs.realpathSync(path.dirname(resolved));
      resolved = path.join(dir, path.basename(resolved));
    } catch {}
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertNoOverwrite(outputs, inputs) {
  const outList = (Array.isArray(outputs) ? outputs : [outputs]).filter(Boolean);
  const inList = (Array.isArray(inputs) ? inputs : [inputs]).filter(Boolean);

  const resolvedInputs = inList.map((inp) => ({ original: inp, normalized: normalizePath(inp) }));

  for (const out of outList) {
    const normOut = normalizePath(out);
    for (const inp of resolvedInputs) {
      if (normOut === inp.normalized) {
        die(`output file would overwrite input file: ${inp.original}`);
      }
    }
  }
}

function checkOutExt(outPath, allowedExts) {
  if (!outPath) return null;
  const rawExt = path.extname(outPath);
  const ext = rawExt.toLowerCase();
  if (!allowedExts.includes(ext)) {
    const list = allowedExts.length === 1
      ? allowedExts[0]
      : `${allowedExts.slice(0, -1).join(", ")} or ${allowedExts.at(-1)}`;
    die(`-o must end in ${list} (got ${rawExt || "no extension"})`);
  }
  return ext;
}

function parseArgs(argv, command) {
  const out = { _: [] };
  // Everything after `--` is positional, also names that start with "-"; added after the unknown-option check below.
  const afterDashDash = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      afterDashDash.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-o" || a === "--out") out.out = argv[++i];
    else if (a === "--strict") out.strict = true;
    else if (a === "--json") out.json = true;
    else if (a === "--csv") out.csv = true;
    else if (a === "--no-split") out.noSplit = true;
    else if (a === "--max-nodes") out.maxNodes = Number(argv[++i]);
    else if (a.startsWith("--max-nodes=")) out.maxNodes = Number(a.slice("--max-nodes=".length));
    else if (a === "--max-files") out.maxFiles = Number(argv[++i]);
    else if (a.startsWith("--max-files=")) out.maxFiles = Number(a.slice("--max-files=".length));
    else if (a === "--migration-dir" || a.startsWith("--migration-dir=")) {
      const val = a === "--migration-dir" ? argv[++i] : a.slice("--migration-dir=".length);
      if (!out.migrationDirs) out.migrationDirs = [];
      for (const piece of String(val == null ? "" : val).split(",")) out.migrationDirs.push(piece);
    }
    else if (a === "--max-file-size") out.maxFileSize = Number(argv[++i]);
    else if (a.startsWith("--max-file-size=")) out.maxFileSize = Number(a.slice("--max-file-size=".length));
    else if (a === "--max-depth") out.maxDepth = Number(argv[++i]);
    else if (a.startsWith("--max-depth=")) out.maxDepth = Number(a.slice("--max-depth=".length));
    else if (a === "--render-helm") out.renderHelm = argv[++i];
    else if (a.startsWith("--render-helm=")) out.renderHelm = a.slice("--render-helm=".length);
    else if (a === "--helm-bin") out.helmBin = argv[++i];
    else if (a.startsWith("--helm-bin=")) out.helmBin = a.slice("--helm-bin=".length);
    else if (a === "--include-tests") out.includeTests = true;
    else if (a === "--ignore") {
      const val = argv[++i];
      if (!out.ignore) out.ignore = [];
      else if (!Array.isArray(out.ignore)) out.ignore = [out.ignore];
      out.ignore.push(val);
    } else if (a.startsWith("--ignore=")) {
      const val = a.slice("--ignore=".length);
      if (!out.ignore) out.ignore = [];
      else if (!Array.isArray(out.ignore)) out.ignore = [out.ignore];
      out.ignore.push(val);
    } else if (a === "--rules") {
      out.rules = argv[++i];
    } else if (a.startsWith("--rules=")) {
      out.rules = a.slice("--rules=".length);
    } else if (a === "--md") {
      out.md = argv[++i];
    } else if (a.startsWith("--md=")) {
      out.md = a.slice("--md=".length);
    } else if (a === "--markdown") {
      out.markdown = argv[++i];
    } else if (a.startsWith("--markdown=")) {
      out.markdown = a.slice("--markdown=".length);
    } else if (a === "--state") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        out.state = argv[++i];
      } else {
        out.state = true;
      }
    } else if (a.startsWith("--state=")) {
      out.state = a.slice("--state=".length);
    } else if (a === "--baseline") {
      out.baseline = argv[++i];
    } else if (a.startsWith("--baseline=")) {
      out.baseline = a.slice("--baseline=".length);
    } else if (a === "--exceptions") {
      out.exceptions = argv[++i];
    } else if (a.startsWith("--exceptions=")) {
      out.exceptions = a.slice("--exceptions=".length);
    } else if (a === "--override") {
      const val = argv[++i];
      if (!out.override) out.override = [];
      else if (!Array.isArray(out.override)) out.override = [out.override];
      out.override.push(val);
    } else if (a.startsWith("--override=")) {
      const val = a.slice("--override=".length);
      if (!out.override) out.override = [];
      else if (!Array.isArray(out.override)) out.override = [out.override];
      out.override.push(val);
    } else if (a === "--override-by") {
      out.overrideBy = argv[++i];
    } else if (a.startsWith("--override-by=")) {
      out.overrideBy = a.slice("--override-by=".length);
    } else if (a === "--pr-author") {
      out.prAuthor = argv[++i];
    } else if (a.startsWith("--pr-author=")) {
      out.prAuthor = a.slice("--pr-author=".length);
    } else if (a === "--override-permission") {
      out.overridePermission = argv[++i];
    } else if (a.startsWith("--override-permission=")) {
      out.overridePermission = a.slice("--override-permission=".length);
    } else if (a === "--override-reason") {
      out.overrideReason = argv[++i];
    } else if (a.startsWith("--override-reason=")) {
      out.overrideReason = a.slice("--override-reason=".length);
    } else if (a === "--owner-teams") {
      out.ownerTeams = argv[++i];
    } else if (a.startsWith("--owner-teams=")) {
      out.ownerTeams = a.slice("--owner-teams=".length);
    } else if (a === "--now") {
      out.now = argv[++i];
    } else if (a.startsWith("--now=")) {
      out.now = a.slice("--now=".length);
    } else if (a === "--policy-from") {
      out.policyFrom = argv[++i];
    } else if (a.startsWith("--policy-from=")) {
      out.policyFrom = a.slice("--policy-from=".length);
    } else if (a === "--max-commits") {
      out.maxCommits = Number(argv[++i]);
    } else if (a.startsWith("--max-commits=")) {
      out.maxCommits = Number(a.slice("--max-commits=".length));
    } else if (a === "--since") {
      out.since = argv[++i];
    } else if (a.startsWith("--since=")) {
      out.since = a.slice("--since=".length);
    } else if (a === "--until") {
      out.until = argv[++i];
    } else if (a.startsWith("--until=")) {
      out.until = a.slice("--until=".length);
    } else if (a === "--as-of") {
      out.asOf = argv[++i];
    } else if (a.startsWith("--as-of=")) {
      out.asOf = a.slice("--as-of=".length);
    } else if (a === "--repo-url") {
      out.repoUrl = argv[++i];
    } else if (a.startsWith("--repo-url=")) {
      out.repoUrl = a.slice("--repo-url=".length);
    } else if (a === "--branch") {
      out.branch = argv[++i];
    } else if (a.startsWith("--branch=")) {
      out.branch = a.slice("--branch=".length);
    } else if (a === "--changed-from") {
      out.changedFrom = argv[++i];
    } else if (a.startsWith("--changed-from=")) {
      out.changedFrom = a.slice("--changed-from=".length);
    } else if (a === "--brief") {
      out.brief = true;
    } else if (a === "--only") {
      out.only = argv[++i];
    } else if (a.startsWith("--only=")) {
      out.only = a.slice("--only=".length);
    } else if (a === "--limit") {
      out.limit = Number(argv[++i]);
    } else if (a.startsWith("--limit=")) {
      out.limit = Number(a.slice("--limit=".length));
    } else if (a === "--offset") {
      out.offset = Number(argv[++i]);
    } else if (a.startsWith("--offset=")) {
      out.offset = Number(a.slice("--offset=".length));
    } else if (a === "--cache-dir") {
      out.cacheDir = argv[++i];
    } else if (a.startsWith("--cache-dir=")) {
      out.cacheDir = a.slice("--cache-dir=".length);
    } else if (a === "--import") {
      const val = argv[++i];
      if (!out.import) out.import = [];
      else if (!Array.isArray(out.import)) out.import = [out.import];
      out.import.push(val);
    } else if (a.startsWith("--import=")) {
      const val = a.slice("--import=".length);
      if (!out.import) out.import = [];
      else if (!Array.isArray(out.import)) out.import = [out.import];
      out.import.push(val);
    } else if (a === "--include-untracked") {
      out.includeUntracked = true;
    } else if (a === "--head-sha") {
      out.headSha = argv[++i];
    } else if (a.startsWith("--head-sha=")) {
      out.headSha = a.slice("--head-sha=".length);
    } else if (a === "--log-all") {
      out.logAll = true;
    } else if (a === "--override-sha") {
      out.overrideSha = argv[++i];
    } else if (a.startsWith("--override-sha=")) {
      out.overrideSha = a.slice("--override-sha=".length);
    } else if (a === "--pr-comments") {
      out.prComments = argv[++i] ?? "";
    } else if (a.startsWith("--pr-comments=")) {
      out.prComments = a.slice("--pr-comments=".length);
    } else if (a === "--bot-login") {
      out.botLogin = argv[++i] ?? "";
    } else if (a.startsWith("--bot-login=")) {
      out.botLogin = a.slice("--bot-login=".length);
    } else if (a === "--version" || a === "-v") {
      out.version = true;
    } else if (a === "--help" || a === "-h") {
      // Only flags set help here. A bare `help` is only a help request in the first position after the subcommand (see
      // isHelpRequest), never when it is an option value or a later positional.
      out.help = true;
    }
    else out._.push(a);
  }

  // Reject unknown options before command-specific argument checks
  for (const arg of out._) {
    if (arg.startsWith("-") && arg !== "-") {
      const cmd = command ? ` (run 'archtour help ${command}')` : " (run 'archtour help')";
      die(`unknown option ${arg}${cmd}`, 3);
    }
  }
  out._.push(...afterDashDash);

  return out;
}

async function handleScanCommand(dirArg = ".", opts = {}) {
  const dir = dirArg || ".";

  let result;
  try {
    result = scanRepo(dir, opts);
  } catch (err) {
    die(err.message);
  }
  const { spec, found, skipped, truncated, reason, defaultIgnoredDirs } = result;

  const allInputs = [path.resolve(dir)];
  for (const f of found) {
    allInputs.push(path.resolve(dir, f.path));
  }

  if (opts.out) {
    assertNoOverwrite([path.resolve(opts.out)], allInputs);
  }

  const ext = checkOutExt(opts.out, [".json"]);

  if (truncated) {
    console.error(`⚠️ Partial scan: ${String(reason || "").replace(/\.+$/, "")}. Removed/added sources are not reported; narrow 'paths' or raise --max-files.`);
  }

  for (const f of found) {
    console.log(`found ${f.path}`);
  }
  for (const s of skipped) {
    if (s.reason === "default-ignored") {
      continue;
    }
    if (s.reason === "ignored" || s.reason === "(ignored)") {
      console.log(`skipped (ignored): ${s.path}`);
    } else {
      console.log(`skipped ${s.path}: ${s.reason}`);
    }
  }

  if (defaultIgnoredDirs > 0) {
    console.log(`ignored by default: ${defaultIgnoredDirs} dirs (use --include-tests to scan them)`);
  }

  const folderName = path.basename(path.resolve(dir)) || "repo";
  const out = path.resolve(opts.out || `${folderName}-architecture${ext || ".json"}`);
  assertNoOverwrite([out], allInputs);
  ensureDir(path.dirname(out));
  fs.writeFileSync(out, JSON.stringify(spec, null, 2) + "\n");
  console.log(`wrote ${out}`);
  return out;
}

async function handleFactsCommand(targetArg = ".", opts = {}) {
  const target = targetArg || ".";
  if (!fs.existsSync(target)) die(`no such file or directory: ${target}`);

  const stat = fs.statSync(target);
  let files = [];
  let truncated = false;
  let reason = null;

  if (stat.isFile()) {
    let content = "";
    try {
      content = fs.readFileSync(target, "utf8").replace(/^\uFEFF/, "");
    } catch (err) {
      die(`failed to read file: ${err.message}`);
    }
    files.push({ path: path.basename(target), content, fullPath: path.resolve(target) });
  } else {
    const disc = discoverFiles(target, opts);
    files = disc.files;
    truncated = disc.truncated;
    reason = disc.reason;
    if (disc.truncated) {
      console.error(`notice: ${disc.unexaminedCount || 0} candidate files were not checked; raise --max-files`);
    }
  }

  const facts = extractFacts(files, { truncated, reason });

  if (opts.json) {
    console.log(JSON.stringify(facts, null, 2));
    return;
  }

  console.log(`Architecture Facts: ${path.resolve(target)}`);
  console.log(`  Sources: ${facts.sources.length}`);
  console.log(`  Entities: ${facts.entities.length}`);
  const byKind = {};
  for (const e of facts.entities) {
    byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  }
  for (const [k, count] of Object.entries(byKind)) {
    console.log(`    ${k}: ${count}`);
  }
  console.log(`  Relations: ${facts.relations.length}`);
  if (facts.errors.length > 0) {
    console.log(`  Warnings/Errors: ${facts.errors.length}`);
    for (const err of facts.errors) {
      console.log(`    ⚠️ ${err.message || err}`);
    }
  }
}

async function handleChangesCommand(baseDir, headDir, opts = {}) {
  if (!baseDir || !headDir) {
    die("missing inputs: archtour changes <baseDir> <headDir> [--json]");
  }
  if (!fs.existsSync(baseDir)) die(`base directory does not exist: ${baseDir}`);
  if (!fs.existsSync(headDir)) die(`head directory does not exist: ${headDir}`);

  const baseDisc = discoverFiles(baseDir, opts);
  const baseFacts = extractFacts(baseDisc.files, { truncated: baseDisc.truncated, reason: baseDisc.reason });

  const headDisc = discoverFiles(headDir, opts);
  const headFacts = extractFacts(headDisc.files, { truncated: headDisc.truncated, reason: headDisc.reason });

  if (baseDisc.truncated || headDisc.truncated) {
    const unexamined = (baseDisc.unexaminedCount || 0) + (headDisc.unexaminedCount || 0);
    console.error(`notice: ${unexamined} candidate files were not checked; raise --max-files`);
  }

  const diff = diffFacts(baseFacts, headFacts);

  if (opts.json) {
    console.log(JSON.stringify(diff, null, 2));
    return;
  }

  console.log(`Architecture Changes (${diff.events.length} events):`);
  if (diff.events.length === 0) {
    console.log("  No architecture changes");
  } else {
    for (const ev of diff.events) {
      console.log(`  - [${ev.type}] ${ev.message}`);
    }
  }
}

async function handleBaselineCommand(targetArg, opts = {}) {
  const targetDir = targetArg || ".";
  if (!fs.existsSync(targetDir)) die(`no such file or directory: ${targetDir}`, 3);

  const outPath = opts.out || opts.o || path.join(targetDir, ".archtour", "baseline.json");

  let rulesResult;
  try {
    rulesResult = loadRules(opts.rules, { headDir: targetDir });
  } catch (err) {
    die(err.message, 3);
  }

  // Load imported findings for baseline
  let importedFindings = [];
  if (opts.import && opts.import.length > 0) {
    try {
      importedFindings = loadImportedFindings(opts.import, targetDir);
      applyImportedRuleConfig(importedFindings, rulesResult.rules, opts.now);
      importedFindings = importedFindings.filter(f => f.level !== "off");
    } catch (err) {
      const msg = err?.message || String(err);
      die(msg, err.exitCode || 3);
    }
  }

  const disc = discoverFiles(targetDir, opts);
  if (disc.truncated) {
    const unexamined = disc.unexaminedCount || 0;
    die(`${unexamined} candidate files were not checked; raise --max-files`, 3);
  }

  const facts = extractFacts(disc.files, { truncated: disc.truncated, reason: disc.reason });
  const events = extractStateEvents(facts);
  const { findings } = evaluateRules(rulesResult.rules, { events }, {}, facts, opts);

  const counts = {};
  for (const f of findings) {
    if (f.level === "off") continue;
    counts[f.ruleId] = (counts[f.ruleId] || 0) + 1;
  }

  // Include imported findings in baseline counts
  for (const f of importedFindings) {
    if (f.level === "off") continue;
    counts[f.ruleId] = (counts[f.ruleId] || 0) + 1;
  }

  const sortedCounts = { archtourVersion: VERSION };
  for (const k of Object.keys(counts).sort()) {
    if (k !== "archtourVersion") sortedCounts[k] = counts[k];
  }

  ensureDir(path.dirname(path.resolve(outPath)));
  fs.writeFileSync(path.resolve(outPath), JSON.stringify(sortedCounts, null, 2) + "\n");
  console.log(`wrote baseline to ${outPath}`);
}

async function handleCheckCommand(baseDir, headDir, opts = {}) {
  const renderHelmMode = opts.renderHelm === undefined ? "auto" : String(opts.renderHelm);
  if (!["auto", "on", "off"].includes(renderHelmMode)) {
    die(`invalid --render-helm: "${renderHelmMode}". Must be "auto", "on" or "off"`, 3);
  }
  opts = { ...opts, renderHelm: renderHelmMode };
  const isStateMode = Boolean(opts.state);
  const isChangedMode = Boolean(opts.changedFrom);
  const stateDir = (typeof opts.state === "string" ? opts.state : null) || baseDir;
  const targetDir = baseDir || ".";

  let inGit = false;
  if (isChangedMode) {
    inGit = await isInsideGitRepo(targetDir);
    if (!inGit) {
      console.error("notice: not in a git repository; falling back to full scan");
    }
  }

  if (isStateMode) {
    if (!stateDir || typeof stateDir !== "string" || !stateDir.trim()) {
      die("check needs <base> <head>, --changed-from <ref> or --state <dir>", 3);
    }
    if (!fs.existsSync(stateDir)) {
      die(`directory does not exist: ${stateDir}`, 3);
    }
  } else if (isChangedMode && inGit) {
    if (!opts.changedFrom || typeof opts.changedFrom !== "string" || !opts.changedFrom.trim()) {
      die("check needs <base> <head>, --changed-from <ref> or --state <dir>", 3);
    }
    if (!fs.existsSync(targetDir)) {
      die(`directory does not exist: ${targetDir}`, 3);
    }
  } else {
    if (!baseDir || !headDir || typeof baseDir !== "string" || typeof headDir !== "string" || !baseDir.trim() || !headDir.trim()) {
      die("check needs <base> <head>, --changed-from <ref> or --state <dir>", 3);
    }
    if (!fs.existsSync(baseDir)) die(`base directory does not exist: ${baseDir}`, 3);
    if (fs.statSync(baseDir).isFile()) die(`base is a file, expected a directory: ${baseDir}`, 3);
    if (!fs.existsSync(headDir)) die(`head directory does not exist: ${headDir}`, 3);
    if (fs.statSync(headDir).isFile()) die(`head is a file, expected a directory: ${headDir}`, 3);
  }

  const policyFrom = opts.policyFrom || "base";
  if (policyFrom !== "base" && policyFrom !== "head") {
    die(`invalid --policy-from: "${policyFrom}". Must be "base" or "head"`, 3);
  }

  // Validate new agent output flags
  if (opts.brief && opts.json) {
    die("--brief cannot be combined with --json", 3);
  }
  if (opts.only !== undefined) {
    const levels = String(opts.only).split(",").map(s => s.trim()).filter(Boolean);
    const validLevels = ["hard", "soft", "warn", "advisory"];
    for (const level of levels) {
      if (!validLevels.includes(level)) {
        die("--only takes hard, soft, warn, advisory (comma-separated)", 3);
      }
    }
  }
  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1) {
      die("--limit takes a whole number >= 1", 3);
    }
  }
  if (opts.offset !== undefined) {
    if (!Number.isInteger(opts.offset) || opts.offset < 0) {
      die("--offset takes a whole number >= 0", 3);
    }
  }

  let policyDir;
  let isBootstrap = false;
  let policyCleanup = () => {};

  if (isStateMode) {
    policyDir = stateDir;
  } else if (isChangedMode && inGit) {
    let res;
    try {
      res = await resolveBasePolicy(targetDir, opts.changedFrom, policyFrom);
    } catch (err) {
      die(`--changed-from: ${err.message}`, 3);
    }
    policyDir = res.policyDir;
    isBootstrap = res.isBootstrap;
    policyCleanup = res.cleanup;
  } else if (policyFrom === "head") {
    policyDir = headDir || targetDir;
  } else {
    // policyFrom === "base"
    const baseHasArchtour = fs.existsSync(path.join(baseDir, ".archtour"));
    if (!baseHasArchtour) {
      policyDir = baseDir;
      isBootstrap = true;
      console.error("notice: base has no .archtour/, using the built-in recommended rules (a new policy applies after merge)");
    } else {
      policyDir = baseDir;
    }
  }

  let rulesResult;
  try {
    rulesResult = loadRules(opts.rules, { headDir: policyDir, basePath: policyDir, policyDir });
  } catch (err) {
    policyCleanup();
    die(err.message, 3);
  }

  if (rulesResult.warnings && rulesResult.warnings.length > 0) {
    for (const w of rulesResult.warnings) {
      console.error(w.message || w);
    }
  }

  // The Helm policy is read from the same policy folder as rules.yml (the base branch by default).
  let helmConfig;
  try {
    helmConfig = loadHelmConfig(policyDir);
  } catch (err) {
    policyCleanup();
    die(err.message, err.exitCode || 3);
  }
  opts = { ...opts, helmConfig };

  // Load imported findings early so they participate in baseline ratchet
  let importedFindings = [];
  if (opts.import && opts.import.length > 0) {
    try {
      // Determine the checked folder for path normalization:
      // - --state mode: the state directory
      // - --changed-from mode: the target directory (working tree)
      // - folder mode (base head): the head directory (the PR being checked)
      const checkedFolder = isStateMode ? stateDir : (isChangedMode ? targetDir : headDir);
      importedFindings = loadImportedFindings(opts.import, checkedFolder);
      // Apply explicit and wildcard rules from rules.yml to imported findings
      applyImportedRuleConfig(importedFindings, rulesResult.rules, opts.now);
      // Filter out findings with level "off" (suppressed by wildcard rules)
      importedFindings = importedFindings.filter(f => f.level !== "off");
    } catch (err) {
      const msg = err?.message || String(err);
      policyCleanup();
      die(msg, err.exitCode || 3);
    }
  }

  let baseFacts = { entities: [], relations: [] };
  let headFacts = { entities: [], relations: [] };
  let findings = [];
  let events = [];
  let candidateFilesCount = 0;
  let candidatePaths = [];
  let changedSnapshot;
  const baseChartSkips = [];
  const headChartSkips = [];
  let changedPaths = []; // files the change touches (for needsHuman); none in --state mode

  const cache = opts.cacheDir ? new FactsCache(opts.cacheDir) : null;

  if (isStateMode) {
    const headDisc = discoverFiles(stateDir, opts);
    candidateFilesCount = headDisc.files ? headDisc.files.length : 0;
    candidatePaths = headDisc.files ? headDisc.files.map(f => f.path) : [];
    headFacts = extractFacts(headDisc.files, { truncated: headDisc.truncated, reason: headDisc.reason, rootDir: stateDir });
    events = extractStateEvents(headFacts);
    const evalRes = evaluateRules(rulesResult.rules, { events }, {}, headFacts, opts);
    findings = evalRes.findings;
    if (headDisc.truncated) {
      const unexamined = headDisc.unexaminedCount || 0;
      console.error(`notice: ${unexamined} candidate files were not checked; raise --max-files`);
      findings.push({
        ruleId: "scan-truncated",
        level: "hard",
        adjustable: false,
        message: `${unexamined} candidate files were not checked; raise --max-files`,
        owners: [],
        docs: null,
        source: { file: stateDir, line: 1 },
        event: { entityId: "scan:truncated", kind: "scan" }
      });
    }
  } else if (isChangedMode && inGit) {
    if (renderHelmMode === "auto") {
      opts = { ...opts, renderHelm: (await helmAvailable(opts.helmBin)) ? "on" : "off" };
    } else if (renderHelmMode === "on" && !(await helmAvailable(opts.helmBin))) {
      policyCleanup();
      die("--render-helm on: helm not found", 3);
    }

    try {
      changedSnapshot = await getChangedFacts(targetDir, opts.changedFrom, opts, cache);
    } catch (err) {
      policyCleanup();
      die(`--changed-from ${opts.changedFrom}: ${String(err.stderr || err.message).trim()}`, 3);
    }
    candidateFilesCount = changedSnapshot.candidatePaths ? changedSnapshot.candidatePaths.length : 0;
    candidatePaths = changedSnapshot.candidatePaths || [];
    changedPaths = changedSnapshot.changedPaths || [];
    baseFacts = changedSnapshot.baseFacts;
    headFacts = changedSnapshot.headFacts;
    const diff = diffFacts(baseFacts, headFacts);
    events = diff.events;
    const evalRes = evaluateRules(rulesResult.rules, diff, baseFacts, headFacts, opts);
    findings = evalRes.findings;
  } else {
    const discoveryOpts = { ...opts, collectChartInputs: true, collectSkippedCandidates: true };
    const baseDisc = discoverFiles(baseDir, discoveryOpts);
    baseFacts = extractFacts(baseDisc.files, { truncated: baseDisc.truncated, reason: baseDisc.reason, rootDir: baseDir });

    const headDisc = discoverFiles(headDir, discoveryOpts);
    headFacts = extractFacts(headDisc.files, { truncated: headDisc.truncated, reason: headDisc.reason, rootDir: headDir });

    const baseChartInputs = baseDisc.chartInputs;
    const headChartInputs = headDisc.chartInputs;
    candidatePaths = [
      ...new Set([...baseDisc.files.map(f => f.path), ...baseChartInputs.keys()]),
      ...new Set([...headDisc.files.map(f => f.path), ...headChartInputs.keys()])
    ];
    candidateFilesCount = candidatePaths.length;

    // Orchestrator (2026-11-27): only walk for linter config files when a tool is imported, and never into
    // node_modules or .git (folder mode runs on whole repositories).
    const importedToolNames = (opts.import || []).map((imp) => String(imp).split(":")[0]);
    const linterConfigBasenames = new Set(importedToolNames.flatMap((t) => LINTER_CONFIG_FILES[t] || []));
    function listLinterConfigFiles(dir) {
      const out = [];
      if (linterConfigBasenames.size === 0) return out;
      const walk = (abs, rel) => {
        let entries;
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const relPath = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== ".git") walk(path.join(abs, e.name), relPath); }
          else if (e.isFile() && linterConfigBasenames.has(e.name)) out.push(relPath.split(String.fromCharCode(92)).join("/"));
        }
      };
      walk(dir, "");
      return out;
    }
    changedPaths = changedBetweenDirs(baseDir, headDir, [
      ...candidatePaths,
      ...listPolicyFiles(baseDir),
      ...listPolicyFiles(headDir),
      ...listLinterConfigFiles(baseDir),
      ...listLinterConfigFiles(headDir)
    ]);

    const changedSet = new Set(changedPaths);
    for (const facts of [baseFacts, headFacts]) {
      const unchangedFolderSkips = new Set(facts.skipped.filter(s => s.folderSkip && !changedSet.has(s.path)).map(s => s.path));
      facts.skipped = facts.skipped.filter(s => !unchangedFolderSkips.has(s.path));
      facts.errors = facts.errors.filter(e => !e.skipped || !unchangedFolderSkips.has(e.file));
    }

    const diff = diffFacts(baseFacts, headFacts);
    events = diff.events;
    const evalRes = evaluateRules(rulesResult.rules, diff, baseFacts, headFacts, opts);
    findings = evalRes.findings;

    // A chart file the static scan already skipped as a Helm template (a values.yaml containing {{ }}) is reported once.
    const templateSkipped = new Set([...(baseFacts.skipped || []), ...(headFacts.skipped || [])]
      .filter(s => s.reason?.startsWith("Helm template:")).map(s => s.path));
    for (const file of changedPaths) {
      const chartDir = headChartInputs.get(file) ?? baseChartInputs.get(file);
      if (chartDir === undefined || templateSkipped.has(file)) continue;
      const skip = {
        path: file,
        reason: `Helm chart ${chartDir} was not rendered (two-folder mode does not render Helm charts; render it in CI and scan the output)`
      };
      if (baseChartInputs.has(file)) baseChartSkips.push(skip);
      headChartSkips.push(skip);
    }
    if (headChartSkips.length > 0) {
      // Evaluate render coverage separately from static facts, since a chart input can also
      // parse as a standalone source and its existing rules must still run.
      const chartCheck = evaluateRules(rulesResult.rules, {},
        { sources: [], skipped: baseChartSkips }, { skipped: headChartSkips }, opts);
      findings = findings.concat(chartCheck.findings);
    }

    if (baseDisc.truncated || headDisc.truncated) {
      const unexamined = (baseDisc.unexaminedCount || 0) + (headDisc.unexaminedCount || 0);
      console.error(`notice: ${unexamined} candidate files were not checked; raise --max-files`);
      findings.push({
        ruleId: "scan-truncated",
        level: "hard",
        adjustable: false,
        message: `${unexamined} candidate files were not checked; raise --max-files`,
        owners: [],
        docs: null,
        source: { file: headDisc.truncated ? headDir : baseDir, line: 1 },
        event: { entityId: "scan:truncated", kind: "scan" }
      });
    }
  }

  // Policy diff (PR changes to .archtour/ files)
  let policyChanges = [];
  let headPolicyDir = headDir;
  let headPolicyCleanup = () => {};
  if (isChangedMode && inGit) {
    try {
      const res = await resolveBasePolicy(targetDir, null, "head");
      headPolicyDir = res.policyDir;
      headPolicyCleanup = res.cleanup;
    } catch (err) {
      policyCleanup();
      die(`--changed-from: ${err.message}`, 3);
    }
  }
  if (!isStateMode && policyFrom !== "head" && headPolicyDir) {
    if (isBootstrap) {
      const headArchtour = path.join(headPolicyDir, ".archtour");
      let headHasPolicy = false;
      try {
        headHasPolicy = fs.existsSync(headArchtour) && fs.readdirSync(headArchtour).length > 0;
      } catch {}
      if (headHasPolicy) {
        // Validate head policy files (rules, exceptions) so invalid configs exit 3
        const headRulesFile = [
          path.join(headArchtour, "rules.yml"),
          path.join(headArchtour, "rules.yaml")
        ].find(f => fs.existsSync(f));
        if (headRulesFile) {
          try {
            loadRules(null, { headDir: headPolicyDir, basePath: headPolicyDir, policyDir: headPolicyDir });
          } catch (err) {
            policyCleanup();
            die(err.message, err.exitCode || 3);
          }
        }
        const headExcFile = [
          path.join(headArchtour, "exceptions.yml"),
          path.join(headArchtour, "exceptions.yaml")
        ].find(f => fs.existsSync(f));
        if (headExcFile) {
          try {
            loadExceptionsFile(headExcFile, opts);
          } catch (err) {
            policyCleanup();
            die(err.message, err.exitCode || 3);
          }
        }

        policyChanges = ["A new policy takes effect after merge"];
        findings.push({
          ruleId: "policy-changed",
          level: "soft",
          message: "Policy changed in this PR: a new policy takes effect after merge",
          owners: [],
          docs: null,
          event: { entityId: "policy:.archtour", kind: "policy" },
          source: { file: ".archtour", line: 1 },
          changes: policyChanges
        });
      }
    } else {
      try {
        const diffRes = diffPolicy(policyDir, headPolicyDir, { ...opts, baseRules: rulesResult.rules });
        policyChanges = diffRes.allChanges;
        if (diffRes.loosening.length > 0) {
          const ownersSet = new Set();
          for (const item of diffRes.loosening) {
            const itemOwners = Array.isArray(item.owners) ? item.owners : (item.owners ? [item.owners] : []);
            for (const o of itemOwners) {
              if (o) ownersSet.add(o);
            }
          }
          const descriptions = diffRes.loosening.map(l => l.description).join("; ");
          findings.push({
            ruleId: "policy-changed",
            level: "soft",
            message: `Policy changed in this PR: ${descriptions}`,
            owners: Array.from(ownersSet),
            docs: null,
            event: { entityId: "policy:.archtour", kind: "policy" },
            source: { file: ".archtour", line: 1 },
            changes: policyChanges
          });
        }
      } catch (err) {
        policyCleanup();
        die(err.message, err.exitCode || 3);
      }
    }
  }

  // Baseline ratchet
  const baselinePath = opts.baseline || path.join(policyDir, ".archtour", "baseline.json");
  const celebrations = [];
  let baselineAdvisory;
  if (fs.existsSync(baselinePath)) {
    let baselineData;
    try {
      baselineData = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    } catch (err) {
      policyCleanup();
      die(`failed to parse baseline file "${baselinePath}": ${err.message}`, 3);
    }
    const baselineCounts = (baselineData && typeof baselineData === "object" && baselineData.rules && typeof baselineData.rules === "object")
      ? baselineData.rules
      : (baselineData || {});

    const countFor = (ruleId) => ruleId !== "archtourVersion" && Number.isFinite(baselineCounts[ruleId]) ? baselineCounts[ruleId] : 0;
    const oldBaseline = baselineData?.archtourVersion !== VERSION;
    const stateCounts = (facts) => {
      // Comparison-only skips describe this change and were never part of a baseline state scan.
      const comparisonPaths = new Set((facts.skipped || []).filter(s => s.folderSkip || s.coverageOnly).map(s => s.path));
      const snapshot = {
        ...facts,
        skipped: (facts.skipped || []).filter(s => !comparisonPaths.has(s.path)),
        errors: (facts.errors || []).filter(e => !e.skipped || !comparisonPaths.has(e.file))
      };
      const events = extractStateEvents(snapshot);
      const { findings } = evaluateRules(rulesResult.rules, { events }, {}, snapshot, opts);
      const counts = Object.create(null);
      for (const finding of findings) {
        if (finding.level !== "off") counts[finding.ruleId] = (counts[finding.ruleId] || 0) + 1;
      }
      return counts;
    };

    const currentDisc = changedSnapshot ? discoverFiles(targetDir, opts) : null;
    const currentCounts = stateCounts(currentDisc ? extractFacts(currentDisc.files) : headFacts);
    const importedIds = new Set(importedFindings.map(f => f.ruleId));
    let olderProblems = 0;
    let baseCounts = null;
    if (oldBaseline && !isStateMode && rulesResult.rules.some(rule =>
      !importedIds.has(rule.id) && (currentCounts[rule.id] || 0) > countFor(rule.id)
    )) {
      try {
        const snapshot = changedSnapshot && !currentDisc.truncated
          ? await getBaseStateFacts(targetDir, changedSnapshot, currentDisc.files, opts)
          : changedSnapshot ? null : baseFacts;
        if (snapshot && !snapshot.truncated) baseCounts = stateCounts(snapshot);
      } catch {
        // An unavailable base cannot justify relaxing the recorded counts.
      }
    }

    // Include imported findings in ratchet counts
    for (const f of importedFindings) {
      if (f.level === "off") continue;
      currentCounts[f.ruleId] = (currentCounts[f.ruleId] || 0) + 1;
    }

    for (const rule of rulesResult.rules) {
      const ruleId = rule.id;
      const baseCount = countFor(ruleId);
      const currCount = currentCounts[ruleId] || 0;

      if (currCount > baseCount) {
        let limit = baseCount;
        if (oldBaseline && !importedIds.has(ruleId)) {
          if (isStateMode) {
            olderProblems += currCount - baseCount;
          } else if (baseCounts) {
            const observed = baseCounts[ruleId] || 0;
            if (currCount <= observed) {
              olderProblems += currCount - baseCount;
              continue;
            }
            limit = observed;
          }
        }
        findings.push({
          ruleId,
          level: rule.level,
          message: `ratchet: ${ruleId} ${limit} -> ${currCount}`,
          owners: Array.isArray(rule.owners) ? [...rule.owners] : (rule.owners ? [rule.owners] : []),
          docs: rule.docs || null,
          source: { file: path.relative(process.cwd(), baselinePath) || baselinePath, line: 1 }
        });
      } else if (currCount < baseCount) {
        celebrations.push(`🎉 ratchet: ${ruleId} dropped from ${baseCount} to ${currCount}! Run \`archtour baseline\` to lock it in.`);
      }
    }

    // Imported ids are not in the built-in pack; ratchet them too when rules.yml did not declare them.
    const declaredRuleIds = new Set(rulesResult.rules.map((r) => r.id));
    for (const ruleId of importedIds) {
      if (declaredRuleIds.has(ruleId)) continue;
      const baseCount = countFor(ruleId);
      const currCount = currentCounts[ruleId] || 0;
      if (currCount > baseCount) {
        const sample = importedFindings.find((f) => f.ruleId === ruleId);
        findings.push({
          ruleId,
          level: sample?.level || "soft",
          message: `ratchet: ${ruleId} ${baseCount} -> ${currCount}`,
          owners: sample?.owners ? [...sample.owners] : [],
          docs: sample?.docs || null,
          source: { file: path.relative(process.cwd(), baselinePath) || baselinePath, line: 1 }
        });
      } else if (currCount < baseCount) {
        celebrations.push(`🎉 ratchet: ${ruleId} dropped from ${baseCount} to ${currCount}! Run \`archtour baseline\` to lock it in.`);
      }
    }
    if (olderProblems > 0) {
      const previous = typeof baselineData?.archtourVersion === "string"
        ? baselineData.archtourVersion.replace(/[\r\n]/g, " ").trim().slice(0, 100) || "unknown" : "unknown";
      baselineAdvisory = 'baseline.json was written by an older Archtour (' + previous +
        '); this version finds ' + olderProblems + ' older problems it did not count. Run "archtour baseline ." and commit the file.';
    }
  }

  // Add imported findings to main findings array
  for (const f of importedFindings) {
    findings.push(f);
  }

  // Linter config changed findings: if --import <tool> was used and the PR changes
  // a config file of that tool (matched by basename anywhere in the repo), add a soft finding.
  if (opts.import && opts.import.length > 0) {
    const importedTools = new Set();
    for (const imp of opts.import) {
      const colonIdx = imp.indexOf(":");
      if (colonIdx > 0) {
        const tool = imp.slice(0, colonIdx);
        if (SUPPORTED_TOOLS.includes(tool)) {
          importedTools.add(tool);
        }
      }
    }
    for (const tool of importedTools) {
      const configFiles = LINTER_CONFIG_FILES[tool] || [];
      for (const raw of changedPaths) {
        const file = String(raw).split(String.fromCharCode(92)).join("/");
        const baseName = path.basename(file);
        if (configFiles.includes(baseName)) {
          findings.push({
            ruleId: "linter-config-changed",
            level: "soft",
            message: `${tool} config changed in this PR: ${file}`,
            source: { file, line: 1 },
            entity: `config:${file}`,
            entityId: `config:${file}`,
            event: {
              type: "imported.linter-config-changed",
              entityId: `config:${file}`,
              kind: "config",
              source: { file, line: 1 },
              message: `${tool} config changed in this PR: ${file}`
            },
            owners: [],
            docs: null,
            adjustable: true
          });
        }
      }
    }
  }

  // Exceptions
  let excFile = opts.exceptions || path.join(policyDir, ".archtour", "exceptions.yml");
  if (!fs.existsSync(excFile)) {
    const altFile = path.join(policyDir, ".archtour", "exceptions.yaml");
    if (fs.existsSync(altFile)) excFile = altFile;
  }
  if (fs.existsSync(excFile)) {
    try {
      const { exceptions } = loadExceptionsFile(excFile, opts);
      const excWarnings = [];
      applyExceptions(findings, exceptions, excWarnings);
      for (const w of excWarnings) {
        console.error(w);
      }
    } catch (err) {
      die(err.message, err.exitCode || 3);
    }
  }

  // Overrides
  const { auditOverrides } = applyOverrides(findings, rulesResult.rules, opts);

  // Needs-human computation
  const needsHuman = computeNeedsHuman(changedPaths,
    { ...baseFacts, skipped: [...(baseFacts.skipped || []), ...baseChartSkips] },
    { ...headFacts, skipped: [...(headFacts.skipped || []), ...headChartSkips] }, findings, opts.import);

  // Exit code calculation
  let exitCode = getExitCode(findings);
  if (isStateMode && !opts.strict) {
    exitCode = 0;
  }

  // Compute full summary from ALL findings (for verdict line)
  // Counts of active findings (not overridden or excepted), as the --json summary has always counted them.
  const activeForSummary = findings.filter(f => !f.excepted && !f.overridden);
  const fullSummary = {
    hard: activeForSummary.filter(f => f.level === "hard").length,
    soft: activeForSummary.filter(f => f.level === "soft").length,
    warn: activeForSummary.filter(f => f.level === "warn").length,
    advisory: activeForSummary.filter(f => f.level === "advisory").length
  };
  const verdict = exitCode === 1 ? "failed" : exitCode === 2 ? "warning" : "passed";

  // Get filtered/paginated findings for output
  const { outputFindings, totalMatched, showingLine } = getOutputFindings(findings, opts);

  // Markdown output with filtered findings (but title uses all findings)
  const mdReport = formatMarkdownReport(findings, {
    celebrations,
    baselineAdvisory,
    policyChanges,
    headSha: opts.headSha || "",
    auditOverrides,
    candidateFilesExamined: candidateFilesCount,
    noCandidateFiles: candidateFilesCount === 0,
    onlyLevels: opts.only ? String(opts.only).split(",").map(s => s.trim()).filter(Boolean) : null,
    limit: opts.limit,
    offset: opts.offset || 0,
    needsHuman
  });

  // Detect if the markdown was capped: both the per-rule line and the 60,000-character line say "(see the job log".
  const mdWasCapped = mdReport.includes("(see the job log");
  const logAll = Boolean(opts.logAll);
  const shouldPrintFullFindings = logAll || mdWasCapped;

  const mdOutPath = opts.md || opts.markdown;
  if (mdOutPath) {
    try {
      ensureDir(path.dirname(path.resolve(mdOutPath)));
      fs.writeFileSync(path.resolve(mdOutPath), mdReport);
    } catch (err) {
      die(`failed to write markdown report to ${mdOutPath}: ${err.message}`, 3);
    }
  }

  // Full findings go to stderr, so they reach the GitHub Actions job log in every output mode (the Action runs with
  // --json and redirects stdout to a file, so nothing printed there is visible in the log).
  if (shouldPrintFullFindings) {
    const logLines = formatJobLogLines(findings);
    if (logLines.length > 0) {
      console.error("# Full findings");
      for (const line of logLines) {
        console.error(line);
      }
    }
  }

  if (opts.brief) {
    console.log(formatBriefReport(outputFindings, verdict, exitCode, fullSummary, showingLine, baselineAdvisory));
  } else if (opts.json) {
    const activeFindings = findings.filter(f => !f.excepted && !f.overridden);
    const counts = {
      total: findings.length,
      blocking: activeFindings.filter(f => f.level === "hard" || f.level === "soft").length,
      overridden: findings.filter(f => f.overridden).length,
      excepted: findings.filter(f => f.excepted).length,
      warnings: activeFindings.filter(f => f.level === "warn" || f.level === "advisory").length,
      hard: fullSummary.hard,
      soft: fullSummary.soft,
      warn: fullSummary.warn,
      advisory: fullSummary.advisory
    };
    const output = {
      verdict,
      exitCode,
      summary: counts,
      findings: outputFindings,
      overrides: auditOverrides,
      celebrations,
      warnings: [...(rulesResult.warnings || []), ...(baselineAdvisory ? [{ message: baselineAdvisory }] : [])],
      needsHuman
    };
    if (opts.limit !== undefined || opts.offset !== undefined || opts.only !== undefined) {
      output.shown = {
        offset: opts.offset || 0,
        limit: opts.limit ?? null,
        matched: totalMatched
      };
    }
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(mdReport.trimEnd());
    if (celebrations.length > 0 && !mdReport.includes(celebrations[0])) {
      for (const c of celebrations) {
        console.log(c);
      }
    }
  }

  policyCleanup();
  headPolicyCleanup();
  // Writes to a pipe are asynchronous on Linux and macOS: exiting at once cut long --json output short. Wait until
  // stdout has taken everything written so far.
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(exitCode);
}

async function handleAuditHistoryCommand(repoDirArg, opts = {}) {
  const repoDir = repoDirArg || ".";
  let result;
  try {
    result = await auditHistory(repoDir, opts);
  } catch (err) {
    die(err.message, 3);
  }

  const mdOutPath = opts.md || opts.markdown;
  if (mdOutPath) {
    try {
      ensureDir(path.dirname(path.resolve(mdOutPath)));
      fs.writeFileSync(path.resolve(mdOutPath), result.markdown);
    } catch (err) {
      die(`failed to write markdown report to ${mdOutPath}: ${err.message}`, 3);
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.markdown.trimEnd());
  }
}

async function handleAuditLogCommand(repoDirArg, opts = {}) {
  if (opts.json && opts.csv) {
    die("--json and --csv cannot be combined", 3);
  }

  let result;
  try {
    result = await auditLog(repoDirArg || ".", opts);
  } catch (err) {
    die(err.message, err.exitCode || 3);
  }

  let content;
  if (opts.csv) {
    content = formatAuditLogCsv(result);
  } else if (opts.json) {
    content = JSON.stringify(result, null, 2);
  } else {
    content = formatAuditLogText(result);
  }

  if (opts.out) {
    const outPath = path.resolve(opts.out);
    try {
      ensureDir(path.dirname(outPath));
      fs.writeFileSync(outPath, content.endsWith("\n") ? content : `${content}\n`, "utf8");
    } catch (err) {
      die(`failed to write output to ${opts.out}: ${err.message}`, 3);
    }
    return;
  }

  console.log(content);
}

// ---------------------------------------------------------------- main

function printUsage() {
  console.log("usage: archtour <command> [options]");
  console.log("");
  console.log("Commands:");
  console.log("  check [<base> <head>]        Architecture guardrails for a change (the CI gate)");
  console.log("  baseline [<dir>]             Lock in current architecture debt counts");
  console.log("  audit-history [<repoDir>]    Audit violations across git commit history");
  console.log("  policy-log [<repoDir>]        Audit policy changes (exceptions, rules, baseline) across git history");
  console.log("  facts [<dir>|<file>]         Show normalized architecture facts");
  console.log("  changes <baseDir> <headDir>  Show architecture change events between two directories");
  console.log("  scan [<dir>]                 List architecture sources and write a spec JSON");
  console.log("");
  console.log("Run 'archtour help <command>' for the options of a command.");
}

function printCheckHelp() {
  console.log("usage: archtour check [<base> <head>] [--changed-from <ref>] [--state <dir>] [options]");
  console.log("");
  console.log("Options:");
  console.log("  --changed-from <ref>        Compare working tree against git ref");
  console.log("  --state <dir>               Check current state of directory");
  console.log("  --strict                    Treat soft findings as hard in --state mode");
  console.log("  --baseline <file>           Baseline file for ratchet (default: <dir>/.archtour/baseline.json)");
  console.log("  --exceptions <file>         Exceptions file (default: <dir>/.archtour/exceptions.yml)");
  console.log("  --max-files <n>             Maximum candidate files to examine (default: 20000)");
  console.log("  --ignore <glob>             Path or folder to ignore (repeatable)");
  console.log("  --include-tests             Scan test, fixture and example directories");
  console.log("  --migration-dir <path>      Extra folder whose .sql files are migrations (repeatable)");
  console.log("  --max-file-size <MB>        Skip files larger than this (default: 5; Terraform plan JSON: 50)");
  console.log("  --render-helm <mode>        Render Helm charts: auto|on|off (default: auto)");
  console.log("  --helm-bin <path>           Helm binary to use (default: helm)");
  console.log("  --json                      Output machine-readable JSON");
  console.log("  --md, --markdown <file>     Write markdown report to file");
  console.log("  --log-all                   Print every finding to stderr (job log), even if the report is not capped");
  console.log("  --rules <file>              Custom rules file");
  console.log("  --include-untracked         Include untracked files with --changed-from");
  console.log("  --cache-dir <dir>           Directory to cache extracted facts");
  console.log("  --import <tool:path>        Import findings from Squawk, oasdiff, buf or dependency-cruiser output (repeatable)");
  console.log("  --override <rule>           Override a soft finding (repeatable)");
  console.log("  --override-by <user>        Override author");
  console.log("  --override-reason <text>    Override reason");
  console.log("  --owner-teams <teams>       Comma-separated teams of the override author");
  console.log("  --override-permission <permission>  Repository permission for rules without owners (write, maintain, admin)");
  console.log("  --override-sha <sha>        Override commit SHA");
  console.log("  --pr-author <user>          PR author");
  console.log("  --policy-from <base|head>   Base or head policy to use");
  console.log("  --head-sha <sha>            Head commit SHA");
  console.log("  --brief                     One line per finding, verdict last (cannot combine with --json)");
  console.log("  --only <levels>             Comma-separated levels to list: hard,soft,warn,advisory");
  console.log("  --limit <n>                 Maximum findings to show (>=1)");
  console.log("  --offset <n>                Skip first N findings (>=0)");
}

function printBaselineHelp() {
  console.log("usage: archtour baseline [<dir>] [-o <file>] [--rules <file>] [--max-files <n>]");
  console.log("");
  console.log("Lock in current architecture debt counts to baseline.json.");
  console.log("");
  console.log("Options:");
  console.log("  -o, --out <file>            Output path for baseline (default: <dir>/.archtour/baseline.json)");
  console.log("  --rules <file>              Custom rules file");
  console.log("  --max-files <n>             Maximum candidate files to examine (default: 20000)");
  console.log("  --migration-dir <path>      Extra folder whose .sql files are migrations (repeatable)");
  console.log("  --max-file-size <MB>        Skip files larger than this (default: 5; Terraform plan JSON: 50)");
  console.log("  --import <tool:path>        Include imported findings in the baseline (repeatable; tools: squawk, oasdiff, buf, depcruise)");
}

function printFactsHelp() {
  console.log("usage: archtour facts [<dir>|<file>] [--json] [--max-files <n>]");
  console.log("");
  console.log("Extract and display normalized architecture facts.");
  console.log("");
  console.log("Options:");
  console.log("  --json                      Output machine-readable JSON");
  console.log("  --max-files <n>             Maximum candidate files to examine (default: 20000)");
  console.log("  --migration-dir <path>      Extra folder whose .sql files are migrations (repeatable)");
  console.log("  --max-file-size <MB>        Skip files larger than this (default: 5; Terraform plan JSON: 50)");
}

function printChangesHelp() {
  console.log("usage: archtour changes <baseDir> <headDir> [--json] [--max-files <n>]");
  console.log("");
  console.log("Show architecture changes and events between two directories.");
  console.log("");
  console.log("Options:");
  console.log("  --json                      Output machine-readable JSON");
  console.log("  --max-files <n>             Maximum candidate files to examine (default: 20000)");
  console.log("  --migration-dir <path>      Extra folder whose .sql files are migrations (repeatable)");
  console.log("  --max-file-size <MB>        Skip files larger than this (default: 5; Terraform plan JSON: 50)");
}

function printAuditHistoryHelp() {
  console.log("usage: archtour audit-history [<repoDir>] [--max-commits <n>] [--since <date>] [--branch <name>] [--repo-url <url>] [--md <file>] [--json]");
  console.log("");
  console.log("Audit architectural violations across git commit history.");
  console.log("");
  console.log("Options:");
  console.log("  --max-commits <n>           Maximum commits to inspect (default: 200)");
  console.log("  --since <date>              Audit commits since date");
  console.log("  --branch <name>             Branch to audit (default: HEAD)");
  console.log("  --repo-url <url>            Git remote URL for link generation");
  console.log("  --md, --markdown <file>     Write markdown report to file");
  console.log("  --json                      Output machine-readable JSON");
}

function printAuditLogHelp() {
  console.log("usage: archtour policy-log [<repoDir>] [--branch <ref>] [--since <date>] [--until <date>] [--max-commits <n>] [--as-of <YYYY-MM-DD>] [--pr-comments <file>] [--bot-login <login>] [--json | --csv] [--out <file>]");
  console.log("");
  console.log("Audit every change to the Archtour policy (.archtour/ exceptions, rules, baseline) from git history.");
  console.log("");
  console.log("Options:");
  console.log("  --branch <ref>              Branch or ref to walk (default: HEAD)");
  console.log("  --since <date>              Only commits on or after this committer date");
  console.log("  --until <date>              Only commits on or before this committer date");
  console.log("  --max-commits <n>           Maximum policy-changing commits to read (default: 1000)");
  console.log("  --as-of <YYYY-MM-DD>        Date used for exception expiry (default: today UTC)");
  console.log("  --pr-comments <file>        Read PR override records from exported GitHub issue/PR comments JSON");
  console.log("  --bot-login <login>         Bot login expected on PR guardrail comments (default: github-actions[bot])");
  console.log("  --json                      Output machine-readable JSON");
  console.log("  --csv                       Output events as CSV (RFC 4180)");
  console.log("  --out <file>                Write the chosen output to a file instead of stdout");
}

function printScanHelp() {
  console.log("usage: archtour scan [<dir>] [-o out.json] [options]");
  console.log("");
  console.log("List the architecture sources found and write a normalized spec JSON.");
  console.log("");
  console.log("Options:");
  console.log("  -o, --out <file>            Output path (must end in .json)");
  console.log("  --json                      Write JSON (the default output)");
  console.log("  --ignore <path>             Path or folder to ignore (repeatable)");
  console.log("  --include-tests             Scan test, fixture and example directories");
  console.log("  --max-files <n>             Maximum candidate files to examine (default: 20000)");
  console.log("  --migration-dir <path>      Extra folder whose .sql files are migrations (repeatable)");
  console.log("  --max-file-size <MB>        Skip files larger than this (default: 5; Terraform plan JSON: 50)");
  console.log("  --max-nodes <n>             Split large specs at n nodes (default: 15)");
  console.log("  --max-depth <n>             Maximum directory depth to walk (default: 12)");
  console.log("  --no-split                  Do not split large specs into multiple files");
}

// A run is a help request only when help sits in an option position: --help/-h seen by parseArgs as a flag, the leading
// help subcommand, or the first argument after the subcommand. An option VALUE (`--override help`, `--override-reason -h`)
// is never a help request: the GitHub Action passes PR-comment text as option values, so treating a value as help turned
// a failing check green.
function isHelpRequest(cmd, rest, opts) {
  if (opts && opts.help) return true;
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return true;
  return rest[0] === "help";
}

const COMMANDS = new Set(["check", "baseline", "audit-history", "policy-log", "facts", "changes", "scan", "help", "version"]);

// Only names the command in an unknown-option error; the command itself is always the first argument.
function detectCommand(argv) {
  return argv.find((arg) => COMMANDS.has(arg)) || null;
}

async function main() {
  const argv = process.argv.slice(2);
  // The command is the first argument and nothing else is removed, so a value spelled like a command
  // (`--md check`, a folder named `facts`) stays a value.
  const [cmd, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(VERSION);
    return;
  }
  const helpCmd = COMMANDS.has(cmd) ? cmd : detectCommand(argv);
  // An option before the command (`--x 1 check ...`): an unknown one is reported against the command named later.
  if (cmd && cmd.startsWith("-") && cmd !== "--help" && cmd !== "-h") parseArgs(argv, helpCmd);
  const opts = parseArgs(rest, helpCmd);

  const isHelp = isHelpRequest(cmd, rest, opts);
  if (isHelp) {
    const helpTarget = (cmd === "--help" || cmd === "-h" || cmd === "help") ? (rest[0] || "") : (cmd || "");
    if (helpTarget === "check") { printCheckHelp(); return; }
    if (helpTarget === "baseline") { printBaselineHelp(); return; }
    if (helpTarget === "facts") { printFactsHelp(); return; }
    if (helpTarget === "changes") { printChangesHelp(); return; }
    if (helpTarget === "audit-history") { printAuditHistoryHelp(); return; }
    if (helpTarget === "policy-log") { printAuditLogHelp(); return; }
    if (helpTarget === "scan") { printScanHelp(); return; }
    printUsage();
    return;
  }
  // `-v` after a command is not "verbose": printing the version there would skip the check and exit 0.
  if (opts.version) die("--version and -v must be the only argument (run 'archtour --version')", 3);
  if (opts.maxFileSize !== undefined) {
    if (!Number.isFinite(opts.maxFileSize) || opts.maxFileSize <= 0 || opts.maxFileSize > 1024) {
      die("--max-file-size must be a number of MB between 0 and 1024", 3);
    }
  }
  setSettings({ migrationDirs: opts.migrationDirs, maxFileSizeMb: opts.maxFileSize });

  // --import is only for check and baseline
  if (opts.import && opts.import.length > 0 && cmd !== "check" && cmd !== "baseline") {
    die("--import is only for check and baseline", 3);
  }

  const input = opts._[0];
  if (cmd === "scan") await handleScanCommand(input, opts);
  // `check` is ONLY the guardrails command.
  else if (cmd === "check") {
    const isState = opts.state !== undefined && opts.state !== false;
    const isChanged = opts.changedFrom !== undefined && opts.changedFrom !== false;
    if (isState) {
      const stateDir = (typeof opts.state === "string" ? opts.state : null) || opts._[0];
      if (!stateDir || typeof stateDir !== "string" || !stateDir.trim()) {
        die("check needs <base> <head>, --changed-from <ref> or --state <dir>", 3);
      }
    } else if (isChanged) {
      if (typeof opts.changedFrom !== "string" || !opts.changedFrom.trim()) {
        die("check needs <base> <head>, --changed-from <ref> or --state <dir>", 3);
      }
    } else {
      if (!opts._[0] || !opts._[1] || typeof opts._[0] !== "string" || typeof opts._[1] !== "string" || !opts._[0].trim() || !opts._[1].trim()) {
        die("check needs <base> <head>, --changed-from <ref> or --state <dir>", 3);
      }
    }
    await handleCheckCommand(opts._[0], opts._[1], opts);
  }
  else if (cmd === "baseline") await handleBaselineCommand(opts._[0], opts);
  else if (cmd === "facts") await handleFactsCommand(input, opts);
  else if (cmd === "changes") await handleChangesCommand(opts._[0], opts._[1], opts);
  else if (cmd === "audit-history") await handleAuditHistoryCommand(input, opts);
  else if (cmd === "policy-log") await handleAuditLogCommand(input, opts);
  else die("usage: archtour <check|baseline|audit-history|policy-log|facts|changes|scan> [options]  (run 'archtour help')");
}

function handleError(err) {
  if (process.env.ARCHTOUR_DEBUG === "1") {
    console.error(err);
  } else {
    let msg = err?.message || String(err);
    if (err?.code === "EISDIR") {
      msg = `"${err.path || "input"}" is a directory, expected a file`;
    } else if (err?.code === "ENOENT") {
      msg = `no such file or directory: ${err.path || ""}`.trim();
    }
    msg = msg.replace(/^Error:\s*/, "");
    if (msg.startsWith("archtour: ")) {
      console.error(msg);
    } else {
      console.error(`archtour: ${msg}`);
    }
  }
  process.exit(1);
}

// npm installs the bin as a symlink on Linux/macOS (node_modules/.bin/archtour -> tools/diagram.mjs): compare real paths,
// or the command does nothing and exits 0.
const realArgv1 = (() => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return process.argv[1] ? path.resolve(process.argv[1]) : "";
  }
})();
const isMain = process.argv[1] && (
  realArgv1 === fs.realpathSync(fileURLToPath(import.meta.url)) ||
  process.argv[1].endsWith("diagram.mjs") ||
  process.argv[1].endsWith("cli.mjs")
);
if (isMain) {
  process.on("uncaughtException", handleError);
  process.on("unhandledRejection", handleError);
  main().catch(handleError);
}
