import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { parsePrismaSchema, parseDockerCompose, parseOpenApi } from "./from-code.mjs";
import { splitLargeSpec } from "./split.mjs";
import { isSqlMigrationCandidate } from "./facts-sql.mjs";
import { isTerraformPlanJson } from "./facts-terraform.mjs";
import { getMaxFileBytes, getMaxFileMb } from "./settings.mjs";

function plural(count, singular, plural = `${singular}s`) {
  return count === 1 ? singular : plural;
}

const HEAVY_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "vendor",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "bower_components",
  "Pods"
]);

const DEFAULT_TEST_DIR_NAMES = new Set([
  "fixtures",
  "__fixtures__",
  "testdata",
  "test",
  "tests",
  "__tests__",
  "e2e",
  "examples",
  "example",
  "samples",
  "sample"
]);

function shouldSkipDir(name) {
  return name.startsWith(".") || HEAVY_DIR_NAMES.has(name) || HEAVY_DIR_NAMES.has(name.toLowerCase());
}

export { shouldSkipDir, DEFAULT_TEST_DIR_NAMES };

// True when a Chart.yaml/Chart.yml exists in this file's folder or any ancestor (up to rootDir).
export function hasChartAncestor(fullPath, rootDir = null, ignoreCharts = null) {
  if (!fullPath) return false;
  let curr = path.dirname(path.resolve(fullPath));
  const stopDir = rootDir ? path.resolve(rootDir) : null;
  while (curr) {
    let found = false;
    try {
      const entries = fs.readdirSync(curr, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && (entry.name === "Chart.yaml" || entry.name === "Chart.yml")) {
          const resolved = path.resolve(curr, entry.name);
          if (!ignoreCharts || !ignoreCharts.has(resolved)) {
            found = true;
            break;
          }
        }
      }
    } catch {}
    if (found) return true;
    if (stopDir && path.resolve(curr) === stopDir) break;
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return false;
}

function stripYamlComment(line) {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
    } else if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
    } else if (ch === "#" && !inSingleQuote && !inDoubleQuote && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isKubernetes = doc => isMap(doc) && typeof doc.apiVersion === "string" && typeof doc.kind === "string";
const isComposeName = filename => /^(?:docker-compose|compose).*\.ya?ml$/i.test(filename);
const isOpenApiName = filename => /^(?:openapi|swagger).*\.ya?ml$/i.test(filename);
const pipelineKeys = ["stages", "jobs", "pipelines", "parameters"];

export function classifyYaml(filePath, content, object = null) {
  const filename = filePath.split(/[\\/]/).pop();
  let docs;
  try {
    if (object !== null) {
      docs = [object];
    } else {
      docs = YAML.parseAllDocuments(content, { logLevel: "error", merge: true }).map(doc => {
        if (doc.errors.length) throw doc.errors[0];
        return doc.toJSON();
      });
    }
  } catch {
    // With no parsed shape, keep the old routing so the same parser can report the error.
    if (isComposeName(filename) || /^\s*services\s*:/m.test(content)) return "Services";
    if (isOpenApiName(filename) || /^\s*(?:openapi|swagger)\s*:/m.test(content)) return "API";
    if (/^\s*apiVersion\s*:/m.test(content) && /^\s*kind\s*:/m.test(content)) return "Kubernetes";
    return null;
  }

  if (docs.some(isKubernetes)) return "Kubernetes";
  if (isComposeName(filename) || docs.some(doc => isMap(doc?.services) &&
      !pipelineKeys.some(key => Object.hasOwn(doc, key)) &&
      Object.values(doc.services).some(service => isMap(service) &&
        (typeof service.image === "string" || Object.hasOwn(service, "build"))))) return "Services";
  if (docs.some(doc => isMap(doc) && !isMap(doc.openapi) && !isMap(doc.swagger) && (Object.hasOwn(doc, "openapi") || Object.hasOwn(doc, "swagger")))) return "API";
  return null;
}

export function isHelmTemplate(filePath, content, fullPath = null, rootDir = null, ignoreCharts = null, checkChartAncestor = true) {
  // No template syntax = plain YAML, wherever it lives.
  if (typeof content !== "string" || !content.includes("{{")) return false;
  const norm = (fullPath || filePath || "").replace(/\\/g, "/");
  const parts = norm.split("/");
  const templatesIdx = parts.lastIndexOf("templates");
  if (checkChartAncestor && templatesIdx !== -1 && templatesIdx < parts.length - 1 &&
      hasChartAncestor(fullPath || filePath, rootDir, ignoreCharts)) return true;

  // Ignore YAML comments without changing offsets into the original source.
  const code = content.replace(/[^\n]+/g, line => stripYamlComment(line).padEnd(line.length));
  const actions = [...code.matchAll(/\{\{-?\s*(?:\.|\$|include\b|template\b|if\b|else\b|end\b|range\b|with\b|define\b|block\b|toYaml\b|tpl\b|printf\b|required\b|default\b|lookup\b)/g)];

  try {
    const docs = YAML.parseAllDocuments(content, { logLevel: "error", merge: true });
    if (docs.some(doc => doc.errors.length)) return true;
    if (!actions.length) return false;

    const literalRanges = [];
    for (const doc of docs) {
      if (!YAML.isMap(doc.contents) || typeof doc.get("apiVersion") !== "string" ||
          !["ConfigMap", "Secret"].includes(doc.get("kind"))) continue;
      const data = doc.get("data", true);
      if (!YAML.isMap(data)) continue;
      for (const { value } of data.items) {
        if (YAML.isScalar(value) && value.type !== "PLAIN" && typeof value.value === "string") {
          literalRanges.push(value.range);
        }
      }
    }
    return actions.some(action => !literalRanges.some(([start, end]) =>
      action.index >= start && action.index + action[0].length <= end));
  } catch {
    return true;
  }
}

export function isCandidateFile(filename, relPath = "", fullPath = "") {
  return Boolean(
    /^(?:docker-compose.*|compose.*)\.ya?ml$/i.test(filename) ||
    /\.ya?ml$/i.test(filename) ||
    /\.prisma$/i.test(filename) ||
    /\.json$/i.test(filename) ||
    isSqlMigrationCandidate(relPath, fullPath, filename) ||
    /\.(?:graphql|gql|graphqls)$/i.test(filename) ||
    /\.proto$/i.test(filename)
  );
}

export function isCandidateSource(filePath, opts = {}) {
  if (!filePath || typeof filePath !== "string") return false;
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = norm.split("/");
  const filename = segments.pop();
  if (!filename || filename.startsWith(".")) return false;

  const userIgnoreList = opts.ignore
    ? (Array.isArray(opts.ignore) ? opts.ignore : [opts.ignore])
    : [];
  const normalizedUserIgnores = userIgnoreList
    .map(s => String(s).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);

  let cur = "";
  for (const seg of segments) {
    cur = cur ? `${cur}/${seg}` : seg;
    if (shouldSkipDir(seg)) return false;
    if (!opts.includeTests && (DEFAULT_TEST_DIR_NAMES.has(seg) || DEFAULT_TEST_DIR_NAMES.has(seg.toLowerCase()))) {
      const hasUserIgnoreUnderDir = normalizedUserIgnores.some(p => p.startsWith(cur + "/"));
      if (!hasUserIgnoreUnderDir) return false;
    }
    const isUserIgnored = normalizedUserIgnores.some(p => {
      if (!p.includes("/")) return seg === p || cur === p || cur.startsWith(p + "/");
      return cur === p || cur.startsWith(p + "/");
    });
    if (isUserIgnored) return false;
  }

  const isUserIgnored = normalizedUserIgnores.some(p => {
    if (!p.includes("/")) return filename === p || norm === p;
    return norm === p || norm.startsWith(p + "/");
  });
  if (isUserIgnored) return false;

  return isCandidateFile(filename, norm, norm);
}

/** Text of a file: UTF-16 with a byte-order mark, otherwise UTF-8. Bytes that are neither (a Latin-1 comment) become
 *  replacement characters, so the rules still run. */
export function decodeText(bytes) {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  return utf16 ? new TextDecoder(utf16).decode(bytes) : bytes.toString("utf8").replace(/^\uFEFF/, "");
}

export function unreadableContentReason(bytes) {
  if (bytes.includes(0) && decodeText(bytes).includes("\0")) return "Binary file: use a UTF-8 text file to have it checked";
  return null;
}

// Ignores CRLF: with core.autocrlf an untouched file differs from its blob only in line ends.
export function contentHash(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString("latin1") : bytes;
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n"), Buffer.isBuffer(bytes) ? "latin1" : "utf8").digest("hex");
}

export function skippedSource(filePath, fullPath, reason, bytes) {
  return {
    path: filePath, fullPath, content: "", skipped: true, reason,
    fingerprint: bytes === undefined ? null : contentHash(bytes)
  };
}

function oversizedFingerprint(fullPath, size) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(fullPath, "r");
  try {
    for (let offset = 0; offset < size;) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    return `size:${size}:${hash.digest("hex")}`;
  } finally {
    fs.closeSync(fd);
  }
}

export function scanRepo(dir = ".", opts = {}) {
  const rootDir = path.resolve(dir);
  if (!fs.existsSync(rootDir)) {
    throw new Error(`No Prisma schema, Docker Compose file or OpenAPI JSON found under ${dir}`);
  }

  const maxWalkEntries = opts.maxFiles != null ? Number(opts.maxFiles) : (opts.maxWalkEntries != null ? Number(opts.maxWalkEntries) : 200000);
  const maxDepth = opts.maxDepth != null ? Number(opts.maxDepth) : 12;
  const maxCandidates = 20000;
  const maxCandidateSize = getMaxFileBytes();

  const userIgnoreList = opts.ignore
    ? (Array.isArray(opts.ignore) ? opts.ignore : [opts.ignore])
    : [];
  const normalizedUserIgnores = userIgnoreList
    .map(s => String(s).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);

  const found = [];
  const skipped = [];
  const ignored = [];
  const parseErrors = [];
  let visitedEntriesCount = 0;
  let fileLimitReached = false;
  let candidateCount = 0;
  let truncated = false;
  let unexaminedCount = 0;
  let truncationReason = null;
  let defaultIgnoredDirsCount = 0;

  function walk(currentDir, depth) {
    if (depth > maxDepth || fileLimitReached) return;

    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (fileLimitReached) break;

      visitedEntriesCount++;
      if (visitedEntriesCount > maxWalkEntries) {
        fileLimitReached = true;
        truncated = true;
        truncationReason = `Hit ${maxWalkEntries.toLocaleString()} file limit; scan truncated`;
        const relCurrent = path.relative(rootDir, currentDir).replace(/\\/g, "/") || ".";
        skipped.push({
          path: relCurrent,
          reason: truncationReason
        });
        break;
      }

      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue;

        const relDir = path.relative(rootDir, fullPath).replace(/\\/g, "/");

        const isUserIgnored = normalizedUserIgnores.some(pattern => {
          if (!pattern.includes("/")) {
            return entry.name === pattern || relDir === pattern || relDir.startsWith(pattern + "/");
          }
          return relDir === pattern || relDir.startsWith(pattern + "/");
        });

        if (isUserIgnored) {
          skipped.push({
            path: relDir,
            reason: "ignored"
          });
          ignored.push(relDir);
          continue;
        }

        const isDefaultTestDir = !opts.includeTests && (
          DEFAULT_TEST_DIR_NAMES.has(entry.name) ||
          DEFAULT_TEST_DIR_NAMES.has(entry.name.toLowerCase())
        );

        if (isDefaultTestDir) {
          const hasUserIgnoreUnderDir = normalizedUserIgnores.some(p => p.startsWith(relDir + "/"));
          if (!hasUserIgnoreUnderDir) {
            defaultIgnoredDirsCount++;
            skipped.push({
              path: relDir,
              reason: "default-ignored"
            });
            ignored.push(relDir);
            continue;
          }
        }

        if (depth < maxDepth) {
          walk(fullPath, depth + 1);
        }
      } else if (entry.isFile()) {
        const filename = entry.name;
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");

        const isCandidate = isCandidateFile(filename, relPath, fullPath);

        if (!isCandidate) continue;

        candidateCount++;
        if (candidateCount > maxCandidates) {
          truncated = true;
          unexaminedCount++;
          continue;
        }

        // Skip candidate files exceeding 5 MB
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch (err) {
          skipped.push({ path: relPath, reason: err.message });
          continue;
        }

        if (stat.size > maxCandidateSize) {
          skipped.push({
            path: relPath,
            reason: `File size exceeds ${getMaxFileMb()} MB limit (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`
          });
          continue;
        }

        // 1. Docker Compose
        if (/^(?:docker-compose.*|compose.*)\.ya?ml$/i.test(filename)) {
          let content;
          try {
            content = decodeText(fs.readFileSync(fullPath));
          } catch (err) {
            skipped.push({ path: relPath, reason: err.message, error: err.message });
            parseErrors.push({ path: relPath, error: err.message });
            continue;
          }
          try {
            const spec = parseDockerCompose(content);
            spec.title = `Services · ${relPath}`;
            const serviceCount = spec.nodes ? spec.nodes.length : 0;
            found.push({
              path: relPath,
              kind: "Services",
              spec,
              count: serviceCount,
              summary: `${serviceCount} container ${plural(serviceCount, "service")}`,
              sentence: `${serviceCount} container ${plural(serviceCount, "service")} defined in ${relPath}.`
            });
          } catch (err) {
            skipped.push({ path: relPath, reason: err.message, error: err.message });
            parseErrors.push({ path: relPath, error: err.message });
          }
          continue;
        }

        // 2. OpenAPI / Swagger YAML (or any .yml/.yaml whose top level has openapi/swagger)
        if (/\.ya?ml$/i.test(filename)) {
          let content;
          try {
            content = decodeText(fs.readFileSync(fullPath));
          } catch (err) {
            skipped.push({ path: relPath, reason: err.message, error: err.message });
            parseErrors.push({ path: relPath, error: err.message });
            continue;
          }

          if (isHelmTemplate(relPath, content, fullPath, rootDir)) {
            skipped.push({
              path: relPath,
              reason: "Helm template: render with `helm template` and scan the output",
              helmChart: hasChartAncestor(fullPath, rootDir)
            });
            continue;
          }

          const isOpenApiName = /^(?:openapi.*|swagger.*)\.ya?ml$/i.test(filename);
          let doc;
          try {
            doc = YAML.parse(content, { merge: true, logLevel: "error" });
          } catch (err) {
            if (isOpenApiName || /^\s*(?:openapi|swagger)\s*:/m.test(content)) {
              skipped.push({ path: relPath, reason: err.message, error: err.message });
              parseErrors.push({ path: relPath, error: err.message });
            }
            continue;
          }

          if (doc && typeof doc === "object" && !Array.isArray(doc) && ("openapi" in doc || "swagger" in doc)) {
            try {
              const spec = parseOpenApi(doc);
              spec.title = `API · ${relPath}`;
              const routeCount = (spec.nodes || []).reduce(
                (acc, n) => (n.id === "client" || n.id === "gateway" ? acc : acc + (n.fields ? n.fields.length : 0)),
                0
              );
              const tagCount = (spec.nodes || []).filter(n => n.id !== "client" && n.id !== "gateway").length;
              found.push({
                path: relPath,
                kind: "API",
                spec,
                count: routeCount,
                summary: `${routeCount} API ${plural(routeCount, "route")}`,
                sentence: `${routeCount} API ${plural(routeCount, "route")} across ${tagCount} ${plural(tagCount, "controller")} defined in ${relPath}.`
              });
            } catch (err) {
              skipped.push({ path: relPath, reason: err.message, error: err.message });
              parseErrors.push({ path: relPath, error: err.message });
            }
          } else if (isOpenApiName) {
            const msg = "No OpenAPI specification found in file";
            skipped.push({ path: relPath, reason: msg, error: msg });
            parseErrors.push({ path: relPath, error: msg });
          }
          continue;
        }

        // 3. Prisma Schema
        if (/\.prisma$/i.test(filename)) {
          let content;
          try {
            content = decodeText(fs.readFileSync(fullPath));
          } catch (err) {
            skipped.push({ path: relPath, reason: err.message, error: err.message });
            parseErrors.push({ path: relPath, error: err.message });
            continue;
          }
          try {
            const spec = parsePrismaSchema(content);
            spec.title = `Database · ${relPath}`;
            const modelCount = spec.nodes ? spec.nodes.length : 0;
            found.push({
              path: relPath,
              kind: "Database",
              spec,
              count: modelCount,
              summary: `${modelCount} database ${plural(modelCount, "model")}`,
              sentence: `${modelCount} database ${plural(modelCount, "model")} defined in ${relPath}.`
            });
          } catch (err) {
            skipped.push({ path: relPath, reason: err.message, error: err.message });
            parseErrors.push({ path: relPath, error: err.message });
          }
          continue;
        }

        // 4. OpenAPI / Swagger JSON
        if (/\.json$/i.test(filename)) {
          let content;
          try {
            content = decodeText(fs.readFileSync(fullPath));
          } catch {
            continue;
          }
          let doc;
          try {
            doc = JSON.parse(content);
          } catch (err) {
            if (/^(?:openapi.*|swagger.*)\.json$/i.test(filename) || /"openapi"\s*:|"swagger"\s*:/i.test(content)) {
              skipped.push({ path: relPath, reason: err.message, error: err.message });
              parseErrors.push({ path: relPath, error: err.message });
            }
            continue;
          }
          if (doc && typeof doc === "object" && !Array.isArray(doc) && ("openapi" in doc || "swagger" in doc)) {
            try {
              const spec = parseOpenApi(doc);
              spec.title = `API · ${relPath}`;
              const routeCount = (spec.nodes || []).reduce(
                (acc, n) => (n.id === "client" || n.id === "gateway" ? acc : acc + (n.fields ? n.fields.length : 0)),
                0
              );
              const tagCount = (spec.nodes || []).filter(n => n.id !== "client" && n.id !== "gateway").length;
              found.push({
                path: relPath,
                kind: "API",
                spec,
                count: routeCount,
                summary: `${routeCount} API ${plural(routeCount, "route")}`,
                sentence: `${routeCount} API ${plural(routeCount, "route")} across ${tagCount} ${plural(tagCount, "controller")} defined in ${relPath}.`
              });
            } catch (err) {
              skipped.push({ path: relPath, reason: err.message, error: err.message });
              parseErrors.push({ path: relPath, error: err.message });
            }
          }
          continue;
        }
      }
    }
  }

  walk(rootDir, 0);

  if (found.length === 0 && !truncated) {
    const err = new Error(`No Prisma schema, Docker Compose file or OpenAPI JSON found under ${dir}`);
    err.parseErrors = parseErrors;
    err.skipped = skipped;
    throw err;
  }

  // Sort found items in order Database, Services, API; then by path
  const KIND_ORDER = { Database: 1, Services: 2, API: 3 };
  found.sort((a, b) => (KIND_ORDER[a.kind] || 99) - (KIND_ORDER[b.kind] || 99) || a.path.localeCompare(b.path));

  const seenIds = new Set();
  const overviewNodes = [];
  const steps = [];

  for (const item of found) {
    let baseId = item.kind.toLowerCase();
    let id = baseId;
    let counter = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${counter++}`;
    }
    seenIds.add(id);

    let color = "blue";
    let detailTitle = "Database Models";
    if (item.kind === "Services") {
      color = "violet";
      detailTitle = "Container Services";
    } else if (item.kind === "API") {
      color = "orange";
      detailTitle = "API Endpoints";
    }

    const detail = `### ${detailTitle} (${item.path})\n\nFound **${item.summary}**.\n\nClick the drill badge to explore the detailed diagram.`;

    let sizeUnit = "items";
    if (item.kind === "Database") {
      sizeUnit = plural(item.count, "model");
    } else if (item.kind === "Services") {
      sizeUnit = plural(item.count, "container");
    } else if (item.kind === "API") {
      sizeUnit = plural(item.count, "route");
    }
    const sizeStr = `${item.count} ${sizeUnit}`;

    item.spec.title = `${item.kind} · ${item.path}`;

    const drillSpec = !opts.noSplit
      ? splitLargeSpec(item.spec, { maxNodes: opts.maxNodes != null ? opts.maxNodes : 15 })
      : item.spec;
    item.spec = drillSpec;

    overviewNodes.push({
      id,
      label: `${item.kind} · ${sizeStr}\n${item.path}`,
      shape: "rectangle",
      color,
      tooltip: `${item.kind}: ${item.path}`,
      detail,
      drill: drillSpec
    });

    steps.push({
      title: `${item.kind} (${item.path})`,
      text: item.sentence,
      nodes: [id],
      dive: [id]
    });
  }

  const folderName = path.basename(rootDir) || "Repository";
  const spec = {
    title: `${folderName} architecture`,
    direction: "LR",
    preset: "clean",
    nodes: overviewNodes,
    edges: [],
    steps
  };

  if (unexaminedCount > 0) {
    truncationReason = `${unexaminedCount} candidate files were not checked; raise --max-files`;
    skipped.push({
      path: ".",
      reason: truncationReason
    });
  }

  return {
    spec,
    found,
    skipped,
    parseErrors,
    ignored,
    truncated,
    unexaminedCount,
    reason: truncationReason,
    truncationReason,
    defaultIgnoredDirs: defaultIgnoredDirsCount,
    defaultIgnoredCount: defaultIgnoredDirsCount
  };
}

export function classifyDiscoveredSource(relPath, fullPath, content, { isHelper = false, rootDir = null, chartRoot } = {}) {
  const file = { path: relPath, fullPath, content };
  const filename = path.basename(relPath);
  const isYaml = /\.ya?ml$/i.test(filename);
  const yamlKind = isYaml ? classifyYaml(relPath, content) : null;
  if (yamlKind === "Services") return { ...file, kind: yamlKind };

  if (!isHelper && !yamlKind &&
      (/\.prisma$/i.test(filename) || (/model\s+[A-Za-z0-9_-]+\s*\{/i.test(content) && !/version\s*:/i.test(content)))) {
    return { ...file, kind: "Database" };
  }

  if (isHelper || isYaml) {
    const inChartTemplates = chartRoot != null && relPath.startsWith(chartRoot === "." ? "templates/" : chartRoot + "/templates/");
    // A snapshot supplies its own chart ancestry, independently of the working tree.
    const template = chartRoot === undefined
      ? isHelmTemplate(relPath, content, fullPath, rootDir)
      : (inChartTemplates && content.includes("{{")) || isHelmTemplate(relPath, content, null, null, null, false);
    if (isHelper || template) {
      const reason = "Helm template: render with `helm template` and scan the output";
      const helmChart = chartRoot === undefined ? hasChartAncestor(fullPath, rootDir) : chartRoot !== null;
      return { ...skippedSource(relPath, fullPath, reason, content), helmChart };
    }
    return yamlKind ? { ...file, kind: yamlKind } : undefined;
  }

  if (/\.json$/i.test(filename)) {
    const head4k = content.slice(0, 4096);
    const hasTfTokens = head4k.includes('"format_version"') && head4k.includes('"terraform_version"');
    let doc;
    try {
      doc = JSON.parse(content);
    } catch {
      if (/^(?:openapi.*|swagger.*)\.json$/i.test(filename) || /"openapi"\s*:|"swagger"\s*:/i.test(content)) {
        return { ...file, kind: "API" };
      }
      return hasTfTokens ? { ...file, kind: "Terraform" } : undefined;
    }
    if (doc && typeof doc === "object" && !Array.isArray(doc)) {
      if ("openapi" in doc || "swagger" in doc) return { ...file, kind: "API" };
      if (hasTfTokens && isTerraformPlanJson(relPath, doc)) return { ...file, kind: "Terraform" };
    }
    return;
  }

  if (isSqlMigrationCandidate(relPath, fullPath, filename)) return { ...file, kind: "Database" };
  if (/\.(?:graphql|gql|graphqls)$/i.test(filename)) return { ...file, kind: "GraphQL" };
  if (/\.proto$/i.test(filename)) return { ...file, kind: "Protobuf" };
}

export function discoverFiles(dir = ".", opts = {}) {
  const rootDir = path.resolve(dir);
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Target does not exist: ${dir}`);
  }

  const rootStat = fs.statSync(rootDir);
  if (rootStat.isFile()) {
    const filename = path.basename(rootDir);
    let content = "";
    try {
      content = decodeText(fs.readFileSync(rootDir));
    } catch (err) {
      return {
        files: [],
        skipped: [{ path: filename, reason: err.message }],
        parseErrors: [{ path: filename, error: err.message }],
        ignored: [],
        truncated: false,
        unexaminedCount: 0,
        reason: null,
        defaultIgnoredDirs: 0
      };
    }
    return {
      files: [{ path: filename, fullPath: rootDir, content }],
      skipped: [],
      parseErrors: [],
      ignored: [],
      truncated: false,
      unexaminedCount: 0,
      reason: null,
      defaultIgnoredDirs: 0
    };
  }

  const maxWalkEntries = opts.maxWalkEntries != null ? Number(opts.maxWalkEntries) : 200000;
  const maxDepth = opts.maxDepth != null ? Number(opts.maxDepth) : 12;
  const maxCandidates = opts.maxFiles != null ? Number(opts.maxFiles) : (opts.maxCandidates != null ? Number(opts.maxCandidates) : 20000);
  const maxCandidateSize = getMaxFileBytes();

  const userIgnoreList = opts.ignore
    ? (Array.isArray(opts.ignore) ? opts.ignore : [opts.ignore])
    : [];
  const normalizedUserIgnores = userIgnoreList
    .map(s => String(s).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(Boolean);

  const files = [];
  const skipped = [];
  const ignored = [];
  const parseErrors = [];
  const chartInputs = new Map();
  let visitedEntriesCount = 0;
  let fileLimitReached = false;
  let candidateCount = 0;
  let truncated = false;
  let unexaminedCount = 0;
  let truncationReason = null;
  let defaultIgnoredDirsCount = 0;

  function walk(currentDir, depth, chartDir = null, defaultSkip = null) {
    if (depth > maxDepth || fileLimitReached) return;

    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    if (opts.collectChartInputs && entries.some(entry =>
      entry.isFile() && (entry.name === "Chart.yaml" || entry.name === "Chart.yml")
    )) {
      chartDir = path.relative(rootDir, currentDir).replace(/\\/g, "/") || ".";
    }
    const templatePrefix = chartDir === "." ? "templates/" : `${chartDir}/templates/`;

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (fileLimitReached) break;

      visitedEntriesCount++;
      if (visitedEntriesCount > maxWalkEntries) {
        fileLimitReached = true;
        truncated = true;
        truncationReason = `Hit ${maxWalkEntries.toLocaleString()} file limit; scan truncated`;
        const relCurrent = path.relative(rootDir, currentDir).replace(/\\/g, "/") || ".";
        skipped.push({
          path: relCurrent,
          reason: truncationReason
        });
        break;
      }

      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        const alwaysSkipped = shouldSkipDir(entry.name);
        if (alwaysSkipped && (!opts.collectSkippedCandidates || entry.name.startsWith("."))) continue;

        const relDir = path.relative(rootDir, fullPath).replace(/\\/g, "/");

        const isUserIgnored = normalizedUserIgnores.some(pattern => {
          if (!pattern.includes("/")) {
            return entry.name === pattern || relDir === pattern || relDir.startsWith(pattern + "/");
          }
          return relDir === pattern || relDir.startsWith(pattern + "/");
        });

        if (isUserIgnored) {
          skipped.push({
            path: relDir,
            reason: "ignored"
          });
          ignored.push(relDir);
          continue;
        }

        const isDefaultTestDir = !opts.includeTests && (
          DEFAULT_TEST_DIR_NAMES.has(entry.name) ||
          DEFAULT_TEST_DIR_NAMES.has(entry.name.toLowerCase())
        );

        if (alwaysSkipped || isDefaultTestDir) {
          const hasUserIgnoreUnderDir = normalizedUserIgnores.some(p => p.startsWith(relDir + "/"));
          if (alwaysSkipped || !hasUserIgnoreUnderDir) {
            defaultIgnoredDirsCount++;
            skipped.push({
              path: relDir,
              reason: "default-ignored"
            });
            ignored.push(relDir);
            if (!opts.collectSkippedCandidates) continue;
            if (depth < maxDepth) walk(fullPath, depth + 1, null, defaultSkip || entry.name);
            continue;
          }
        }

        if (depth < maxDepth) {
          walk(fullPath, depth + 1, chartDir, defaultSkip);
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const filename = entry.name;
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");

        if (!defaultSkip && chartDir !== null && !relPath.startsWith(templatePrefix) && /\.(?:ya?ml|json|tpl|tgz)$/i.test(filename) &&
          !normalizedUserIgnores.some(pattern => pattern === relPath || pattern === filename)) {
          chartInputs.set(relPath, chartDir);
        }

        const isHelper = chartDir !== null && relPath.startsWith(templatePrefix) && /\.tpl$/i.test(filename);
        if (!isHelper && !isCandidateFile(filename, relPath, fullPath)) continue;
        if (isHelper && normalizedUserIgnores.some(pattern => pattern === relPath || pattern === filename)) continue;

        if (defaultSkip) {
          const reason = 'in a folder Archtour skips by default (' + defaultSkip + '/); use --include-tests or the paths input to check it';
          files.push({ ...skippedSource(relPath, fullPath, reason), folderSkip: true });
          continue;
        }

        candidateCount++;
        if (candidateCount > maxCandidates) {
          truncated = true;
          unexaminedCount++;
          if (opts.collectSkippedCandidates) {
            files.push({ ...skippedSource(relPath, fullPath, "candidate file limit reached; raise --max-files"), coverageOnly: true });
          }
          continue;
        }

        let stat;
        try {
          if (entry.isSymbolicLink()) {
            const file = skippedSource(relPath, fullPath, "symbolic link: link targets are not read", fs.readlinkSync(fullPath));
            files.push(file);
            skipped.push({ path: relPath, reason: file.reason });
            continue;
          }
          stat = fs.statSync(fullPath);
        } catch (err) {
          files.push(skippedSource(relPath, fullPath, err.message));
          skipped.push({ path: relPath, reason: err.message });
          continue;
        }

        let isTfCandidate = false;
        if (/\.json$/i.test(filename)) {
          try {
            const fd = fs.openSync(fullPath, "r");
            const buf = Buffer.alloc(4096);
            const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
            fs.closeSync(fd);
            const head4k = buf.toString("utf8", 0, bytesRead);
            if (head4k.includes('"format_version"') && head4k.includes('"terraform_version"')) {
              isTfCandidate = true;
            }
          } catch {}
        }

        const maxAllowed = isTfCandidate ? Math.max(50 * 1024 * 1024, getMaxFileBytes()) : maxCandidateSize;
        if (stat.size > maxAllowed) {
          let fingerprint;
          try {
            fingerprint = oversizedFingerprint(fullPath, stat.size);
          } catch (err) {
            parseErrors.push({ path: relPath, error: err.message });
          }
          const capMb = isTfCandidate ? Math.max(50, getMaxFileMb()) : getMaxFileMb();
          const reason = `File size exceeds ${capMb} MB limit (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`;
          skipped.push({
            path: relPath,
            reason
          });
          files.push({
            path: relPath,
            fullPath,
            content: "",
            skipped: true,
            reason,
            fingerprint
          });
          continue;
        }

        let content;
        try {
          const bytes = fs.readFileSync(fullPath);
          const reason = unreadableContentReason(bytes);
          if (reason) {
            files.push(skippedSource(relPath, fullPath, reason, bytes));
            skipped.push({ path: relPath, reason });
            continue;
          }
          content = decodeText(bytes);
        } catch (err) {
          files.push(skippedSource(relPath, fullPath, err.message));
          skipped.push({ path: relPath, reason: err.message, error: err.message });
          parseErrors.push({ path: relPath, error: err.message });
          continue;
        }

        const file = classifyDiscoveredSource(relPath, fullPath, content, { isHelper, rootDir });
        if (file?.skipped) skipped.push({ path: relPath, reason: file.reason, helmChart: file.helmChart });
        if (file) files.push(file);
      }
    }
  }

  walk(rootDir, 0);

  if (unexaminedCount > 0) {
    truncationReason = `${unexaminedCount} candidate files were not checked; raise --max-files`;
    skipped.push({
      path: ".",
      reason: truncationReason
    });
  }

  // Natural sort order (e.g. V2 before V10)
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));

  return {
    files,
    chartInputs,
    skipped,
    parseErrors,
    ignored,
    truncated,
    unexaminedCount,
    reason: truncationReason,
    truncationReason,
    defaultIgnoredDirs: defaultIgnoredDirsCount
  };
}

