// Archtour SQL Migrations Reader & Event Extractor (PostgreSQL + MySQL DDL)
// Dependency-free DDL statement reader and state replay engine.

import { readFileSync } from "node:fs";
import { getMigrationDirs } from "./settings.mjs";

/**
 * Splits SQL script content into statements, respecting:
 * - Single quotes ('...') with '' and \' escapes
 * - Double quotes ("...") with "" and \" escapes
 * - Backticks (`...`) with `` and \` escapes
 * - PostgreSQL dollar-quoted strings ($tag$...$tag$ or $$...$$)
 * - psql commands and inline COPY data
 * - Line comments (-- ...)
 * - Block comments (/* ... * /)
 * Returns array of { text, line }
 */
export function splitSqlStatements(content = "") {
  const statements = [];
  const len = content.length;
  let i = 0;
  let line = 1;
  let stmtStartLine = 1;
  let buf = "";
  let gapEnd = -1;

  // A comment or client command separates tokens. Looks at the source, not at the end of buf: testing buf after every
  // append makes a long statement quadratic.
  function gap(from, to) {
    if (buf && from !== gapEnd && !/\s/.test(content[from - 1])) buf += " ";
    i = gapEnd = to;
  }

  function finishStatement() {
    const text = buf.trim();
    if (text) statements.push({ text, line: stmtStartLine });
    buf = "";
    return text;
  }

  function skipCopyData() {
    const endMarker = /^\\\.[ \t]*\r?$/gm;
    endMarker.lastIndex = i;
    const end = endMarker.exec(content);
    const stop = end ? end.index + end[0].length : len;
    line += (content.slice(i, stop).match(/\n/g) || []).length;
    i = stop;
  }

  while (i < len) {
    const ch = content[i];
    const next = content[i + 1];

    if (ch === "\n") {
      line++;
    }

    // 1. Line comment (-- ...)
    if (ch === "-" && next === "-") {
      const eol = content.indexOf("\n", i + 2);
      if (eol === -1) {
        break;
      }
      gap(i, eol + 1);
      line++;
      continue;
    }

    // 2. Block comment (/* ... */)
    if (ch === "/" && next === "*") {
      const endComment = content.indexOf("*/", i + 2);
      if (endComment === -1) {
        break;
      }
      const commentChunk = content.slice(i, endComment + 2);
      const nlCount = (commentChunk.match(/\n/g) || []).length;
      line += nlCount;

      // A comment separates tokens: `DROP/**/TABLE orders;` must read as `DROP TABLE orders;`.
      gap(i, endComment + 2);
      continue;
    }

    // 2b. MySQL line comment (# ...), but not when it is a PostgreSQL operator inside a statement
    if (ch === "#") {
      const noStatementYet = buf.length === 0;
      const prev = i === 0 ? "\n" : content[i - 1];
      const nextCh = content[i + 1];
      const atLineStartOrSpace = i === 0 || /\s/.test(prev);
      const followedBySpace = nextCh !== undefined && /\s/.test(nextCh);
      const eol = content.indexOf("\n", i + 1);
      const restOfLine = eol === -1 ? content.slice(i + 1) : content.slice(i + 1, eol);
      const startsComment = noStatementYet || (atLineStartOrSpace && followedBySpace && !restOfLine.includes(";"));
      if (startsComment) {
        if (eol === -1) {
          break;
        }
        gap(i, eol + 1);
        line++;
        continue;
      }
    }

    if (ch === "\\") {
      if (next === "\\") {
        gap(i, i + 2);
        continue;
      }
      // `\;` ends a psql statement without sending it, `\G` ends a MySQL one; SQL goes on right after both.
      if (next === ";" || (next === "G" && !/\w/.test(content[i + 2] || ""))) {
        finishStatement();
        i += 2;
        continue;
      }
      // psql commands start with a small letter (or are \! \? \C \H \T). Anything else, like MySQL's NULL `\N`, is a value.
      if (!/[a-z!?]/.test(next || "") && !(/[CHT]/.test(next || "") && !/\w/.test(content[i + 2] || ""))) {
        if (!buf) stmtStartLine = line;
        buf += ch;
        i++;
        continue;
      }
      const start = i;
      const eol = content.indexOf("\n", i);
      const end = eol === -1 ? len : eol;
      const args = content.slice(i + 1, end);
      // A doubled backslash resumes SQL on this line, unless it is inside a quoted psql argument.
      const separator = /^(?:'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^'\x60\\]|\\[^\\])*?(\\\\)/.exec(args);
      const command = separator ? args.slice(0, separator[0].length - 2) : args;
      i = separator ? i + 1 + separator[0].length : end;
      if (/^(?:g|gx|gexec|gset|gdesc|watch|crosstabview)(?=\s|$)/.test(command)) {
        if (isCopyFromStdin(finishStatement())) skipCopyData();
      } else if (/^copy\s/i.test(command) && isCopyFromStdin(command)) {
        skipCopyData();
      } else {
        gap(start, i);
      }
      continue;
    }

    if (!buf && ch !== ";") {
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      stmtStartLine = line;
    }

    // 3. Dollar quoting ($tag$...$tag$ or $$...$$)
    if (ch === "$") {
      const tagMatch = content.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = content.indexOf(tag, i + tag.length);
        if (closeIdx !== -1) {
          const bodyChunk = content.slice(i, closeIdx + tag.length);
          const nlCount = (bodyChunk.match(/\n/g) || []).length;
          line += nlCount;
          buf += bodyChunk;
          i = closeIdx + tag.length;
          continue;
        }
      }
    }

    // 4. Single quote ('...')
    if (ch === "'") {
      buf += ch;
      i++;
      while (i < len) {
        const c = content[i];
        if (c === "\n") line++;
        buf += c;
        if (c === "\\" && i + 1 < len) {
          if (content[i + 1] === "\n") line++;
          buf += content[i + 1];
          i += 2;
          continue;
        }
        if (c === "'") {
          if (content[i + 1] === "'") {
            buf += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // 5. Double quote ("...")
    if (ch === '"') {
      buf += ch;
      i++;
      while (i < len) {
        const c = content[i];
        if (c === "\n") line++;
        buf += c;
        if (c === "\\" && i + 1 < len) {
          if (content[i + 1] === "\n") line++;
          buf += content[i + 1];
          i += 2;
          continue;
        }
        if (c === '"') {
          if (content[i + 1] === '"') {
            buf += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // 6. Backtick (`...`)
    if (ch === "`") {
      buf += ch;
      i++;
      while (i < len) {
        const c = content[i];
        if (c === "\n") line++;
        buf += c;
        if (c === "\\" && i + 1 < len) {
          if (content[i + 1] === "\n") line++;
          buf += content[i + 1];
          i += 2;
          continue;
        }
        if (c === "`") {
          if (content[i + 1] === "`") {
            buf += "`";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // 7. Semicolon: statement terminator
    if (ch === ";") {
      const text = finishStatement();
      i++;
      if (isCopyFromStdin(text)) skipCopyData();
      continue;
    }

    buf += ch;
    i++;
  }

  const trailing = buf.trim();
  if (trailing) {
    statements.push({ text: trailing, line: stmtStartLine });
  }

  return statements;
}

function isCopyFromStdin(text) {
  if (!/^COPY\s/i.test(text)) return false;
  // Ignore quoted names and strings when looking for the COPY source.
  return /\bFROM\s+STDIN\b/i.test(text.replace(/'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"/g, '""'));
}

/**
 * Strips quotes, backticks, and schema qualification from an identifier.
 */
export function cleanIdentifier(raw) {
  if (!raw) return "";
  let s = raw.trim();
  if (s.includes(".")) {
    const parts = s.split(".");
    s = parts[parts.length - 1].trim();
  }
  return s.replace(/^["`]|["`]$/g, "").trim();
}

/**
 * Strips quotes and backticks from an identifier while preserving schema qualification.
 * Lowercases the result.
 */
export function cleanQualifiedName(raw) {
  if (!raw) return "";
  let s = raw.trim().replace(/^\s*ONLY\s+/i, "").replace(/\s*\*\s*$/, "");
  return s
    .split(".")
    .map(p => p.replace(/["`]/g, "").trim().toLowerCase())
    .join(".");
}

/**
 * Detects whether a new type is narrower than the old type:
 * e.g. text -> varchar(n), bigint -> int, varchar(255) -> varchar(100), etc.
 */
export function isTypeNarrowed(oldType, newType) {
  if (!oldType || !newType) return false;
  const o = oldType.trim().toLowerCase();
  const n = newType.trim().toLowerCase();
  if (o === n) return false;

  const oLenMatch = o.match(/^(?:varchar|char|character varying|character)\s*\(\s*(\d+)\s*\)/);
  const nLenMatch = n.match(/^(?:varchar|char|character varying|character)\s*\(\s*(\d+)\s*\)/);

  const isUnboundedText = (t) => ["text", "longtext", "mediumtext", "varchar", "character varying"].includes(t);

  // Unbounded text -> bounded varchar/char
  if (isUnboundedText(o) && nLenMatch) return true;
  if (o === "longtext" && ["mediumtext", "text", "tinytext"].includes(n)) return true;
  if (o === "mediumtext" && ["text", "tinytext"].includes(n)) return true;
  if (o === "text" && ["tinytext"].includes(n)) return true;

  // Bounded varchar/char -> smaller bounded length
  if (oLenMatch && nLenMatch) {
    const oLen = parseInt(oLenMatch[1], 10);
    const nLen = parseInt(nLenMatch[1], 10);
    if (nLen < oLen) return true;
  }

  // Integer types
  const intRanks = {
    "bigint": 4,
    "int8": 4,
    "int": 3,
    "integer": 3,
    "int4": 3,
    "mediumint": 2.5,
    "smallint": 2,
    "int2": 2,
    "tinyint": 1
  };
  const oBase = o.replace(/\s*\(\s*\d+\s*\)/, "");
  const nBase = n.replace(/\s*\(\s*\d+\s*\)/, "");
  if (intRanks[oBase] && intRanks[nBase]) {
    if (intRanks[nBase] < intRanks[oBase]) return true;
  }

  // Decimal / Numeric precision reduction
  const oNumMatch = o.match(/^(?:numeric|decimal)\s*\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\)/);
  const nNumMatch = n.match(/^(?:numeric|decimal)\s*\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\)/);
  if (oNumMatch && nNumMatch) {
    const oPrec = parseInt(oNumMatch[1], 10);
    const nPrec = parseInt(nNumMatch[1], 10);
    if (nPrec < oPrec) return true;
  }

  // Double precision -> Real / Float
  if ((o === "double precision" || o === "double") && (n === "real" || n === "float")) {
    return true;
  }

  return false;
}

/**
 * Checks whether a file path qualifies as an SQL migration candidate:
 * - Inside a directory named migrations, migration, db/migrate, sql/migrations, flyway
 * - In a Drizzle folder (a .sql file whose parent folder is named drizzle, any depth)
 * - Anywhere under a db/changelog folder pair (Liquibase)
 * - Or matching Flyway V<n>__*.sql
 * - Or matching prisma/migrations/<dir>/migration.sql
 * - Or inside a folder configured with --migration-dir
 */
export function isSqlMigrationCandidate(relPath = "", fullPath = "", filename = "") {
  const normRel = (relPath || "").replace(/\\/g, "/");
  const normFull = (fullPath || "").replace(/\\/g, "/");
  const fname = filename || normRel.split("/").pop() || "";

  if (!/\.sql$/i.test(fname)) return false;

  // golang-migrate *.down.sql files are down migrations, not judged (Flyway-named files always are)
  if (isDownMigrationFile(fname)) {
    return false;
  }

  // Flyway matching V<n>__*.sql
  if (/^v\d+.*__.*\.sql$/i.test(fname)) return true;

  // prisma/migrations/*/migration.sql
  if (/(?:^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/i.test(normRel) ||
      /(?:^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/i.test(normFull)) {
    return true;
  }

  // Inside a directory named migrations, migration, db/migrate, sql/migrations, flyway
  const hasMatchingDir = (p) => {
    const parts = p.split("/");
    parts.pop(); // remove file name
    const lowerParts = parts.map(s => s.toLowerCase());
    if (lowerParts.some(s => s === "migrations" || s === "migration" || s === "flyway")) {
      return true;
    }
    // Drizzle: only a .sql file directly inside the drizzle folder
    if (lowerParts.length > 0 && lowerParts[lowerParts.length - 1] === "drizzle") return true;
    for (let i = 0; i < lowerParts.length - 1; i++) {
      if (lowerParts[i] === "db" && lowerParts[i + 1] === "migrate") return true;
      if (lowerParts[i] === "sql" && lowerParts[i + 1] === "migrations") return true;
      if (lowerParts[i] === "db" && lowerParts[i + 1] === "changelog") return true;
    }
    return false;
  };

  if (hasMatchingDir(normRel) || hasMatchingDir(normFull)) return true;

  // Folders configured with --migration-dir (case-sensitive, any depth below the folder)
  for (const dir of getMigrationDirs()) {
    if (normRel.startsWith(dir + "/")) return true;
  }

  return false;
}

/**
 * Helper to split elements inside parentheses by comma, respecting nested parens & quotes.
 */
function splitByComma(str, { bracketIdentifiers = false } = {}) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote !== null) {
      if (ch === quote) {
        if (str[i + 1] === quote) i++;
        else if (quote === "]" || str[i - 1] !== "\\") quote = null;
      }
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (bracketIdentifiers && ch === "[") {
      quote = "]";
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === "," && depth === 0) {
      const item = str.slice(start, i).trim();
      if (item) parts.push(item);
      start = i + 1;
    }
  }
  const last = str.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

/**
 * Parses a column definition element string into structured attributes:
 * { name, type, notNull, hasDefault, primaryKey, unique }
 */
function parseColumnDef(rawDef) {
  const tokens = rawDef.trim().split(/\s+/);
  if (tokens.length < 2) return null;

  const rawName = tokens[0];
  const name = cleanIdentifier(rawName);
  const rest = rawDef.slice(rawName.length).trim();

  // Find where constraints start
  const constraintKeywords = [
    "NOT NULL",
    "NULL",
    "DEFAULT",
    "PRIMARY KEY",
    "UNIQUE",
    "AUTO_INCREMENT",
    "REFERENCES",
    "CHECK",
    "COLLATE",
    "GENERATED"
  ];

  let typeEndIdx = rest.length;
  let parenDepth = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth--;
    else if (parenDepth === 0) {
      const remaining = rest.slice(i);
      for (const kw of constraintKeywords) {
        const regex = new RegExp(`^\\b${kw}\\b`, "i");
        if (regex.test(remaining)) {
          typeEndIdx = i;
          break;
        }
      }
      if (typeEndIdx !== rest.length) break;
    }
  }

  const type = rest.slice(0, typeEndIdx).trim();
  const constraints = rest.slice(typeEndIdx).trim();

  const isSerial = /\b(?:serial|bigserial|smallserial)\b/i.test(type);
  const isAutoInc = /\bAUTO_INCREMENT\b/i.test(constraints) || /\bAUTO_INCREMENT\b/i.test(type);
  const hasDefault = /\bDEFAULT\b/i.test(constraints) || isSerial || isAutoInc;
  const isPk = /\bPRIMARY\s+KEY\b/i.test(constraints);
  const notNull = isPk || (/\bNOT\s+NULL\b/i.test(constraints) && !/\bNULL\b/i.test(constraints.replace(/\bNOT\s+NULL\b/gi, "")));
  const unique = /\bUNIQUE\b/i.test(constraints);

  return {
    name,
    type: type.toLowerCase(),
    notNull,
    hasDefault,
    primaryKey: isPk,
    unique
  };
}

// Flyway applies every V<version>__ / R__ file whatever its suffix, so "V2__x.down.sql" is a normal migration there.
const FLYWAY_NAME = /^(?:[VR]\d+(?:[._]\d+)*__|R__)/i;
const FLYWAY_UNDO_NAME = /^U\d+.*__.*\.sql$/i;

// golang-migrate pairs "<version>_<title>.up.sql" with ".down.sql"; the down file only runs on rollback.
// Flyway undo files ("U<version>__*.sql") are rollback files and are not judged.
export function isDownMigrationFile(filePath = "") {
  const fname = String(filePath).split(/[\/\\]/).pop() || "";
  if (FLYWAY_UNDO_NAME.test(fname)) {
    return true;
  }
  return /\.down\.sql$/i.test(fname) && !FLYWAY_NAME.test(fname);
}

/**
 * Tools that run the WHOLE migration file, so a dbmate/goose/sql-migrate "down" section is still executed there:
 * Prisma (prisma/migrations/<folder>/migration.sql), Drizzle (a .sql directly inside a drizzle/ folder) and
 * Liquibase (anything under db/changelog/). Same path tests as isSqlMigrationCandidate.
 */
function runsWholeMigrationFile(filePath = "") {
  const norm = String(filePath || "").replace(/\\/g, "/");
  if (/(?:^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/i.test(norm)) return true;
  const parts = norm.split("/");
  parts.pop();
  const lowerParts = parts.map(s => s.toLowerCase());
  if (lowerParts.length > 0 && lowerParts[lowerParts.length - 1] === "drizzle") return true;
  for (let i = 0; i < lowerParts.length - 1; i++) {
    if (lowerParts[i] === "db" && lowerParts[i + 1] === "changelog") return true;
  }
  return false;
}

/**
 * Strips down sections from SQL migration content:
 * - dbmate: -- migrate:down
 * - goose: -- +goose Down
 * - sql-migrate: -- +migrate Down
 * Sections are dropped only when the file also has the matching Up marker and is not Flyway-named.
 * Replaces lines in down sections with blanks to preserve line numbering.
 */
export function stripDbmateDownSections(content = "", filePath = "") {
  if (typeof content !== "string") {
    return content;
  }

  const fname = String(filePath).split(/[\/\\]/).pop() || "";
  // Flyway versioned (V) and repeatable (R) migrations execute all statements regardless of down comments
  if (FLYWAY_NAME.test(fname)) {
    return content;
  }
  if (runsWholeMigrationFile(filePath)) {
    return content;
  }

  const hasDbmateUp = /^\s*--\s*migrate\s*:\s*up\b/im.test(content);
  const hasDbmateDown = /^\s*--\s*migrate\s*:\s*down\b/im.test(content);
  const activeDbmate = hasDbmateUp && hasDbmateDown;

  const hasGooseUp = /^\s*--\s*\+goose\s+Up\b/im.test(content);
  const hasGooseDown = /^\s*--\s*\+goose\s+Down\b/im.test(content);
  const activeGoose = hasGooseUp && hasGooseDown;

  const hasSqlMigrateUp = /^\s*--\s*\+migrate\s+Up\b/im.test(content);
  const hasSqlMigrateDown = /^\s*--\s*\+migrate\s+Down\b/im.test(content);
  const activeSqlMigrate = hasSqlMigrateUp && hasSqlMigrateDown;

  if (!activeDbmate && !activeGoose && !activeSqlMigrate) {
    return content;
  }

  const lines = content.split(/\r?\n/);
  let isDown = false;
  const resultLines = [];
  for (const line of lines) {
    let isDownMarker = false;
    let isUpMarker = false;

    if (activeDbmate) {
      if (/^\s*--\s*migrate\s*:\s*down\b/i.test(line)) isDownMarker = true;
      if (/^\s*--\s*migrate\s*:\s*up\b/i.test(line)) isUpMarker = true;
    }
    if (activeGoose) {
      if (/^\s*--\s*\+goose\s+Down\b/i.test(line)) isDownMarker = true;
      if (/^\s*--\s*\+goose\s+Up\b/i.test(line)) isUpMarker = true;
    }
    if (activeSqlMigrate) {
      if (/^\s*--\s*\+migrate\s+Down\b/i.test(line)) isDownMarker = true;
      if (/^\s*--\s*\+migrate\s+Up\b/i.test(line)) isUpMarker = true;
    }

    if (isDownMarker) {
      isDown = true;
      resultLines.push("");
      continue;
    }
    if (isUpMarker) {
      isDown = false;
      resultLines.push(line);
      continue;
    }
    if (isDown) {
      resultLines.push("");
    } else {
      resultLines.push(line);
    }
  }
  return resultLines.join("\n");
}

// T-192 (B): a statement fills a table when it mentions the table and reads/writes rows.
function sqlFillsTable(text, tableName) {
  const unquoted = String(text || "").replace(/["`]/g, "");
  const escaped = tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = "[^A-Za-z0-9_$]";
  const mentions = new RegExp(`(?:^|${boundary})${escaped}(?:$|${boundary})`, "i").test(unquoted);
  return mentions && (/\b(?:INSERT|SELECT|COPY|MERGE)\b/i.test(unquoted) || /\bREPLACE\s+INTO\b/i.test(unquoted));
}

// T-192 (C): masks string literals and quoted identifiers, keeping offsets and newlines.
function maskSqlLiterals(text) {
  const chars = text.split("");
  const len = text.length;
  let i = 0;
  while (i < len) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      chars[i] = " ";
      i++;
      while (i < len) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            chars[i] = " ";
            chars[i + 1] = " ";
            i += 2;
            continue;
          }
          if (text[i - 1] === "\\") {
            chars[i] = " ";
            i++;
            continue;
          }
          chars[i] = " ";
          i++;
          break;
        }
        if (text[i] !== "\n") chars[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === "$") {
      const m = text.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
      if (m) {
        const close = text.indexOf(m[0], i + m[0].length);
        if (close !== -1) {
          for (let k = i; k < close + m[0].length; k++) {
            if (text[k] !== "\n") chars[k] = " ";
          }
          i = close + m[0].length;
          continue;
        }
      }
    }
    i++;
  }
  return chars.join("");
}

const SQL_IDENT = "(?:\"(?:[^\"]|\"\")*\"|`(?:[^`]|``)*`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)";
const SQL_NAME = `${SQL_IDENT}(?:\\s*\\.\\s*${SQL_IDENT})*`;
const QUALIFIED_ALTER_TABLE = new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${SQL_NAME})\\s+([\\s\\S]+)$`, "i");
const QUALIFIED_CREATE_TABLE = new RegExp(`^CREATE\\s+(?:(?:TEMPORARY|TEMP|UNLOGGED)\\s+)?TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${SQL_NAME})(?=\\s*(?:\\(|\\s+AS\\b))`, "i");
const CREATE_INDEX = new RegExp(`^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${SQL_NAME})\\s+ON\\s+(?:ONLY\\s+)?(${SQL_NAME})\\s*(?:USING\\s+${SQL_IDENT}\\s*)?(?=\\()`, "i");
const DROP_INDEX = /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i;
const DROP_TABLE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?\s*$/i;
const ALTER_RENAME_TABLE = new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${SQL_NAME})\\s+RENAME\\s+TO\\s+(${SQL_IDENT})$`, "i");
const CONSTRAINT_NAME = new RegExp(`^CONSTRAINT\\s+(${SQL_IDENT})\\s+`, "i");
const ADD_COLUMN = new RegExp(`^ADD\\s+(?:COLUMN\\s+)?(IF\\s+NOT\\s+EXISTS\\s+)?(${SQL_IDENT})\\s+([\\s\\S]+)$`, "i");
const DROP_CONSTRAINT = new RegExp(`^DROP\\s+(?:CONSTRAINT|FOREIGN\\s+KEY|CHECK|INDEX|KEY)\\s+(?:IF\\s+EXISTS\\s+)?(${SQL_IDENT})(?:\\s+(?:CASCADE|RESTRICT))?$`, "i");
const STRICT_TEXT_INDEX_COLUMN = new RegExp(`^(?:lower|upper)\\s*\\(\\s*(${SQL_IDENT})\\s*\\)(?:\\s+(?:ASC|DESC))?$`, "i");
const SIMPLE_INDEX_COLUMN = new RegExp(`^(${SQL_IDENT})(?:\\s+(?:ASC|DESC))?(?:\\s+NULLS\\s+(?:FIRST|LAST))?$`, "i");
const PLAIN_NAME = new RegExp(`^${SQL_NAME}$`);
const SQL_IDENTIFIER_TOKEN = new RegExp(SQL_IDENT, "g");

function qualifiedIdentifier(raw) {
  return (raw.match(SQL_IDENTIFIER_TOKEN) || []).map(cleanSqlIdentifier);
}

function constraintColumnList(text) {
  const masked = maskSqlLiterals(text);
  if (masked[0] !== "(") return [];
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "(") depth++;
    else if (masked[i] === ")" && --depth === 0) {
      return splitByComma(text.slice(1, i), { bracketIdentifiers: true });
    }
  }
  return [];
}

// PostgreSQL and SQLite name indexes in the table's schema. A standalone DROP INDEX has
// no ON table clause, so use the owner from earlier migrations when the replay knows it.
const indexOwnersByEntities = new WeakMap();
// Keep creation paths across the replay. Null means a known DROP, and an
// undefined value means the table may already have existed.
const tableBirthsByEntities = new WeakMap();
const columnBirthsByEntities = new WeakMap();
const DROP_COLUMN = new RegExp(`^DROP\\s+COLUMN\\s+(?:IF\\s+EXISTS\\s+)?(${SQL_IDENT})(?:\\s+(?:CASCADE|RESTRICT))?$`, "i");
const RENAME_COLUMN = new RegExp(`^RENAME\\s+COLUMN\\s+(${SQL_IDENT})\\s+TO\\s+(${SQL_IDENT})$`, "i");
const sqlTableKey = parts => JSON.stringify(parts.map(part => part.toLowerCase()));
const INSERT_TARGET = new RegExp(`^INSERT\\s+INTO\\s+(${SQL_NAME})(?=\\s|\\(|$)`, "i");
const UPDATE_TARGET = new RegExp(`^UPDATE\\s+(?:ONLY\\s+)?(${SQL_NAME})(?=\\s|$)`, "i");
const ASSIGNMENT_COLUMN = new RegExp(`^(?:${SQL_IDENT}\\s*\\.\\s*)*(${SQL_IDENT})$`);

function constraintEvents(statements, file, entities) {
  const indexOwners = indexOwnersByEntities.get(entities) || new Map();
  indexOwnersByEntities.set(entities, indexOwners);
  const tableBirths = tableBirthsByEntities.get(entities) || new Map();
  tableBirthsByEntities.set(entities, tableBirths);
  const columnBirths = columnBirthsByEntities.get(entities) || new Map();
  columnBirthsByEntities.set(entities, columnBirths);
  const temporaryTables = new Set();
  const droppedConstraints = new Set();
  const droppedIndexes = new Map();
  const nullableColumns = new Map();
  const reported = new Set();
  const events = [];

  const nameKey = (table, name) => JSON.stringify([table, name.toLowerCase()]);
  const indexKey = (parts, schema) => nameKey(sqlTableKey(parts.length > 1 ? parts.slice(0, -1) : schema), parts.at(-1));

  function report(tableParts, kind, name, line, fillsWithSameValue = false) {
    const table = sqlTableKey(tableParts);
    const key = nameKey(table, name);
    const creationFile = tableBirths.get(table);
    if (temporaryTables.has(table) || creationFile === file || droppedConstraints.has(key) || reported.has(key)) return;
    reported.add(key);
    const tableName = tableParts.join(".");
    const canDefer = kind === "CHECK" || kind === "FOREIGN KEY";
    const remedy = canDefer ? "Clean the rows first, or use NOT VALID and validate later." : "Clean the rows first.";
    events.push({
      type: "sql.constraint_on_existing_rows",
      entityId: `db.constraint:${key}`,
      kind: "db.constraint",
      ...(creationFile && { tableCreationFile: creationFile }),
      source: { file, line },
      message: fillsWithSameValue
        ? `Adding UNIQUE '${name}' to table '${tableName}' gives every existing row the same default value, so the constraint fails if the table has two or more rows.`
        : `Adding ${kind} '${name}' to table '${tableName}' can fail on existing rows. ${remedy}`
    });
  }

  for (const { text, line } of statements) {
    const create = text.match(QUALIFIED_CREATE_TABLE);
    if (create) {
      const table = sqlTableKey(qualifiedIdentifier(create[2]));
      if (/^CREATE\s+TEMP(?:ORARY)?\b/i.test(text)) {
        temporaryTables.add(table);
      } else if (tableBirths.get(table) === null) {
        tableBirths.set(table, file);
      } else if (!tableBirths.has(table)) {
        tableBirths.set(table, create[1] ? undefined : file);
      }
      if (/\bAS\s+(?:\(\s*)?SELECT\b/i.test(maskSqlLiterals(text)) && tableBirths.get(table)) tableBirths.set(table, undefined);
      continue;
    }

    const dropTable = text.match(DROP_TABLE);
    if (dropTable) {
      for (const name of splitByComma(dropTable[1], { bracketIdentifiers: true })) {
        const key = sqlTableKey(qualifiedIdentifier(name));
        if (!temporaryTables.delete(key)) tableBirths.set(key, null);
        nullableColumns.delete(key);
        columnBirths.delete(key);
        for (const [index, owner] of indexOwners) {
          if (owner === key) indexOwners.delete(index);
        }
      }
      continue;
    }

    const rename = text.match(ALTER_RENAME_TABLE);
    if (rename) {
      const parts = qualifiedIdentifier(rename[1]);
      const from = sqlTableKey(parts);
      const to = sqlTableKey([...parts.slice(0, -1), cleanSqlIdentifier(rename[2])]);
      if (from !== to) {
        if (temporaryTables.delete(from)) {
          temporaryTables.add(to);
        } else {
          tableBirths.set(to, tableBirths.get(from) ?? undefined);
          tableBirths.set(from, null);
          const columns = columnBirths.get(from);
          if (columns) columnBirths.set(to, columns);
          else columnBirths.delete(to);
          columnBirths.delete(from);
        }
      }
      continue;
    }

    const dropIndex = text.match(DROP_INDEX);
    if (dropIndex) {
      for (const item of splitByComma(dropIndex[1], { bracketIdentifiers: true })) {
        const named = item.match(new RegExp(`^(${SQL_NAME})\\s+ON\\s+(${SQL_NAME})$`, "i"));
        if (named) {
          const parts = qualifiedIdentifier(named[2]);
          const key = indexKey(qualifiedIdentifier(named[1]), parts.slice(0, -1));
          droppedIndexes.set(key, sqlTableKey(parts));
          indexOwners.delete(key);
        } else if (PLAIN_NAME.test(item)) {
          const key = indexKey(qualifiedIdentifier(item), []);
          if (!droppedIndexes.has(key)) droppedIndexes.set(key, indexOwners.get(key));
          indexOwners.delete(key);
        }
      }
      continue;
    }

    const index = text.match(CREATE_INDEX);
    if (index) {
      const parts = qualifiedIdentifier(index[3]);
      const table = sqlTableKey(parts);
      const indexParts = qualifiedIdentifier(index[2]);
      const key = indexKey(indexParts, parts.slice(0, -1));
      indexOwners.set(key, table);
      const spec = text.slice(index[0].length);
      const nullsDistinct = !/\bNULLS\s+NOT\s+DISTINCT\b/i.test(maskSqlLiterals(spec));
      const hasNullColumn = nullsDistinct && usesOnlyNewNullColumns(spec, nullableColumns.get(table));
      const isReplacement = droppedIndexes.has(key) && (droppedIndexes.get(key) ?? table) === table;
      if (index[1] && !isReplacement && !hasNullColumn) report(parts, "UNIQUE INDEX", indexParts.at(-1), line);
      continue;
    }

    for (const { update, lineOffset } of migrationUpdates(text)) {
      if (update.whereClause !== null) continue;
      const table = sqlTableKey(update.tableParts);
      if (temporaryTables.has(table)) continue;
      const tableCreationFile = tableBirths.get(table);
      const addedColumnFiles = updateColumnFiles(update, columnBirths.get(table));
      const name = update.tableParts.join(".");
      events.push({
        type: "sql.update_without_where",
        entityId: `db.table:${name}`,
        kind: "db.table",
        tableCreationFile,
        addedColumnFiles,
        source: { file, line: line + lineOffset },
        message: `All rows of table '${name}' can be overwritten (UPDATE without WHERE)`
      });
    }

    // A new table filled from another one holds old rows (SQLite rebuild: create, copy, drop, rename).
    const filled = text.match(INSERT_TARGET);
    if (filled && findTopLevelKeyword(maskSqlLiterals(text), "SELECT") >= 0) {
      const table = sqlTableKey(qualifiedIdentifier(filled[1]));
      if (tableBirths.get(table)) tableBirths.set(table, undefined);
    }

    // A write before the constraint can invalidate the guaranteed NULL values.
    if (nullableColumns.size) {
      const insert = text.match(INSERT_TARGET);
      if (insert) nullableColumns.delete(sqlTableKey(qualifiedIdentifier(insert[1])));
      const target = text.match(UPDATE_TARGET);
      const nullable = target && nullableColumns.get(sqlTableKey(qualifiedIdentifier(target[1])));
      if (nullable?.size) {
        const update = parseBackfillUpdate(text);
        if (!update) {
          nullable.clear();
        } else {
          for (const assignment of splitByComma(update.setList, { bracketIdentifiers: true })) {
            const equals = maskSqlLiterals(assignment).indexOf("=");
            const lhs = equals < 0 ? null : assignment.slice(0, equals).trim().match(ASSIGNMENT_COLUMN);
            if (!lhs) {
              nullable.clear();
              break;
            }
            if (!isLiteralNullValue(assignment.slice(equals + 1))) nullable.delete(cleanSqlIdentifier(lhs[1]).toLowerCase());
          }
        }
      }
    }

    const alter = text.match(QUALIFIED_ALTER_TABLE);
    if (!alter) continue;
    const parts = qualifiedIdentifier(alter[1]);
    const table = sqlTableKey(parts);
    const nocheck = /^WITH\s+NOCHECK\s+/i;
    const skipValidation = nocheck.test(alter[2]);
    const actions = splitByComma(alter[2].replace(nocheck, ""), { bracketIdentifiers: true });
    const nullable = nullableColumns.get(table) || new Set();
    nullableColumns.set(table, nullable);

    // A multi-action ALTER can add the column after the constraint in the statement.
    const additions = actions.map(action => {
      if (/^ADD\s+(?!COLUMN\b)(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX|KEY|FULLTEXT|SPATIAL|PARTITION|PROJECTION)\b/i.test(action)) return null;
      const add = action.match(ADD_COLUMN);
      if (!add) return null;
      const column = cleanSqlIdentifier(add[2]);
      const masked = maskSqlLiterals(add[3]);
      const defaultIdx = findTopLevelKeyword(masked, "DEFAULT");
      const hasGeneratedValue = /\b(?:serial|bigserial|smallserial|AUTO_INCREMENT|IDENTITY|GENERATED)\b/i.test(masked);
      const needsValue = /\b(?:NOT\s+NULL|PRIMARY\s+KEY)\b/i.test(masked);
      const defaultTail = defaultIdx < 0 ? "" : add[3].slice(defaultIdx + 7);
      const hasNullDefault = /^(?:\s*\()*\s*NULL(?=\s|::|\)|$)/i.test(defaultTail);
      const isNull = !add[1] && !hasGeneratedValue && !needsValue && (defaultIdx === -1 || hasNullDefault);
      if (isNull) nullable.add(column.toLowerCase());
      const generatedDefault = /\b(?:gen_random_uuid|uuid_generate_v[13457]|nextval|uuid|uuid_short|random|rand)\s*\(/i;
      const fillsWithSameValue = !add[1] && defaultIdx >= 0 && !hasNullDefault && !hasGeneratedValue &&
        !generatedDefault.test(masked.slice(defaultIdx + 7));
      return { column, masked, definition: add[3], isNull, fillsWithSameValue, conditional: Boolean(add[1]) };
    });

    let columns = columnBirths.get(table);
    for (const [i, action] of actions.entries()) {
      const inline = additions[i];
      if (inline && !inline.conditional) {
        if (!columns) {
          columns = new Map();
          columnBirths.set(table, columns);
        }
        columns.set(inline.column.toLowerCase(), file);
      }
      if (columns?.size) {
        const removed = action.match(DROP_COLUMN);
        if (removed) columns.delete(cleanSqlIdentifier(removed[1]).toLowerCase());
        const renamed = action.match(RENAME_COLUMN);
        if (renamed) {
          const oldColumn = cleanSqlIdentifier(renamed[1]).toLowerCase();
          const newColumn = cleanSqlIdentifier(renamed[2]).toLowerCase();
          const origin = columns.get(oldColumn);
          columns.delete(oldColumn);
          if (origin) columns.set(newColumn, origin);
          else columns.delete(newColumn);
        }
      }

      const drop = action.match(DROP_CONSTRAINT);
      if (drop) {
        droppedConstraints.add(nameKey(table, cleanSqlIdentifier(drop[1])));
        continue;
      }
      if (skipValidation) continue;

      if (inline) {
        const inlineName = offset => {
          const named = inline.definition.slice(0, offset).match(new RegExp(`\\bCONSTRAINT\\s+(${SQL_IDENT})\\s*$`, "i"));
          return named ? cleanSqlIdentifier(named[1]) : inline.column;
        };
        const unique = inline.fillsWithSameValue ? findTopLevelKeyword(inline.masked, "UNIQUE") : -1;
        if (unique >= 0) report(parts, "UNIQUE", inlineName(unique), line, true);
        const ref = findTopLevelKeyword(inline.masked, "REFERENCES");
        if (ref >= 0 && !inline.isNull && !/\bNOT\s+VALID\s*$/i.test(inline.masked)) {
          report(parts, "FOREIGN KEY", inlineName(ref), line);
        }
        continue;
      }

      const add = action.match(/^ADD\s+([\s\S]+)$/i);
      if (!add) continue;
      const named = add[1].match(CONSTRAINT_NAME);
      const body = add[1].slice(named?.[0].length || 0);
      const kindMatch = body.match(/^(CHECK|FOREIGN\s+KEY|UNIQUE)\b\s*/i);
      if (!kindMatch || /\bNOT\s+VALID\s*$/i.test(maskSqlLiterals(body))) continue;
      const kind = kindMatch[1].toUpperCase().replace(/\s+/g, " ");
      let spec = body.slice(kindMatch[0].length);
      const uniqueIndex = kind === "UNIQUE" && spec.match(new RegExp(`^(?:INDEX|KEY)\\s*(${SQL_IDENT})?\\s*(?=\\()`, "i"));
      if (uniqueIndex) spec = spec.slice(uniqueIndex[0].length);
      if (kind === "UNIQUE" && /^USING\s+INDEX\b/i.test(spec)) continue;
      const keys = spec.replace(/^NULLS\s+(?:NOT\s+)?DISTINCT\s*/i, "");
      if (kind !== "CHECK" && !/^NULLS\s+NOT\s+DISTINCT\b/i.test(spec) && usesOnlyNewNullColumns(keys, nullable)) continue;
      const explicitName = named?.[1] || uniqueIndex?.[1];
      const name = explicitName ? cleanSqlIdentifier(explicitName) : `(${constraintColumnList(keys).join(", ").replace(/\s+/g, " ").slice(0, 80)})`;
      report(parts, kind, name, line);
    }
  }
  return events;
}

function usesOnlyNewNullColumns(spec, nullable) {
  if (!nullable?.size) return false;
  const columns = constraintColumnList(spec);
  return columns.length > 0 && columns.every(column => {
    // LOWER and UPPER preserve NULL. Arbitrary expressions (such as COALESCE) may produce a value.
    const match = column.match(SIMPLE_INDEX_COLUMN) || column.match(STRICT_TEXT_INDEX_COLUMN);
    return match && nullable.has(cleanSqlIdentifier(match[1]).toLowerCase());
  });
}

const SQL_IS_NULL_ATOM = new RegExp(`^(?:(${SQL_IDENT})\\s*\\.\\s*)?(${SQL_IDENT})\\s+IS\\s+NULL$`, "i");

function sqlKeywordAt(text, i, word) {
  if (text.slice(i, i + word.length).toLowerCase() !== word.toLowerCase()) return false;
  const prev = i === 0 ? "" : text[i - 1];
  const next = text[i + word.length] || "";
  return !/[A-Za-z0-9_$]/.test(prev) && !/[A-Za-z0-9_$]/.test(next);
}

// Finds a keyword at parenthesis depth 0. `masked` has string literals and quoted identifiers blanked.
function findTopLevelKeyword(masked, word, fromIndex = 0) {
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && i >= fromIndex && sqlKeywordAt(masked, i, word)) return i;
  }
  return -1;
}

// True when the statement (from `start`) has a WHERE at its own paren depth before its RETURNING.
// `masked` has strings, quoted names and dollar-quoted text blanked, so WHERE inside them is ignored,
// and depth 0 ignores WHERE inside subqueries or CTEs.
function hasOwnWhere(masked, start, end) {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = masked[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) {
      if (sqlKeywordAt(masked, i, "RETURNING")) return false;
      if (sqlKeywordAt(masked, i, "WHERE")) return true;
    }
  }
  return false;
}

function cleanSqlIdentifier(raw) {
  let s = String(raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("`") && s.endsWith("`")) || (s.startsWith("[") && s.endsWith("]"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function stripOuterParens(text) {
  const value = String(text || "").trim();
  if (!value.startsWith("(") || !value.endsWith(")")) return value;

  const masked = maskSqlLiterals(value);
  let wrapperCount = 0;
  for (const ch of value) {
    if (ch === "(") wrapperCount++;
    else if (!/\s/.test(ch)) break;
  }

  // Record the closing offset for each leading opening parenthesis in one scan.
  const closesAt = [];
  let depth = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "(") depth++;
    if (masked[i] === ")") {
      depth--;
      if (depth < 0) break;
      if (depth < wrapperCount && closesAt[depth] === undefined) closesAt[depth] = i;
      if (depth === 0) break;
    }
  }

  let left = 0;
  let right = value.length - 1;
  for (let wrapper = 0; wrapper < wrapperCount && left < right && closesAt[wrapper] === right; wrapper++) {
    do { left++; } while (/\s/.test(value[left] || ""));
    do { right--; } while (/\s/.test(value[right] || ""));
  }
  return value.slice(left, right + 1);
}

// A backfill UPDATE without FROM reaches every NULL only when it has no WHERE, or when its WHERE is exactly
// `<column> IS NULL` or an OR-chain containing that atom, for any column the same UPDATE fills (table-qualified/quoted/bracketed allowed).
// AND conditions, including batched backfills (WHERE email IS NULL AND id BETWEEN 1 AND 1000), are
// deliberately treated as NOT complete: the finding is only a warning, so a partial backfill must warn.
function whereReachesAllNulls(whereClause, columns, tableName, alias) {
  const where = stripOuterParens(whereClause);
  const masked = maskSqlLiterals(where);
  const disjuncts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && sqlKeywordAt(masked, i, "OR")) {
      disjuncts.push(where.slice(start, i));
      start = i + 2;
      i += 1;
    }
  }
  disjuncts.push(where.slice(start));
  const wanted = new Set(columns.map(c => c.toLowerCase()));
  const tableLower = tableName.toLowerCase();
  const aliasLower = alias ? alias.toLowerCase() : "";
  for (const raw of disjuncts) {
    const atom = stripOuterParens(raw);
    const m = atom.match(SQL_IS_NULL_ATOM);
    if (!m) continue;
    if (!wanted.has(cleanSqlIdentifier(m[2]).toLowerCase())) continue;
    if (m[1]) {
      const qualifier = cleanSqlIdentifier(m[1]).toLowerCase();
      if (qualifier !== tableLower && qualifier !== aliasLower) continue;
    }
    return true;
  }
  return false;
}

function isLiteralNullValue(rhs) {
  const value = stripOuterParens(rhs);
  return /^NULL(?:\s*::[\s\S]+)?$/i.test(value);
}

function parseBackfillUpdate(text, allowJoinedTarget = false) {
  if (!/^\s*UPDATE\b/i.test(text)) return null;
  const masked = maskSqlLiterals(text);
  const updateIdx = masked.search(/\bUPDATE\b/i);
  const setIdx = findTopLevelKeyword(masked, "SET", updateIdx + 6);
  if (setIdx === -1) return null;

  const prefix = text.slice(updateIdx + 6, setIdx).trim();
  const prefixMatch = prefix.match(new RegExp(`^(?:ONLY\\s+)?(${SQL_IDENT}(?:\\s*\\.\\s*${SQL_IDENT})*)(?:\\s+(?:AS\\s+)?(${SQL_IDENT}))?$`, "i"));
  const joinTarget = !prefixMatch && allowJoinedTarget &&
    prefix.match(new RegExp(`^(${SQL_NAME})(?=\\s|,)`, "i"));
  if (!prefixMatch && !joinTarget) return null;
  const tableParts = qualifiedIdentifier((prefixMatch || joinTarget)[1]);
  const tableRaw = tableParts.at(-1);
  const alias = prefixMatch?.[2] ? cleanSqlIdentifier(prefixMatch[2]) : "";

  const afterSet = setIdx + 3;
  const fromIdx = findTopLevelKeyword(masked, "FROM", afterSet);
  const whereIdx = findTopLevelKeyword(masked, "WHERE", afterSet);
  const returningIdx = findTopLevelKeyword(masked, "RETURNING", afterSet);
  let setEnd = masked.length;
  for (const idx of [fromIdx, whereIdx, returningIdx]) {
    if (idx !== -1 && idx < setEnd) setEnd = idx;
  }
  const setList = text.slice(afterSet, setEnd);
  let whereClause = null;
  if (whereIdx !== -1 && (returningIdx === -1 || whereIdx < returningIdx)) {
    const whereEnd = returningIdx !== -1 && returningIdx > whereIdx ? returningIdx : text.length;
    whereClause = text.slice(whereIdx + 5, whereEnd);
  }
  return { table: tableRaw, tableParts, alias, setList, whereClause, joined: fromIdx !== -1, joinedTarget: Boolean(joinTarget) };
}

function* migrationUpdates(text) {
  if (/^UPDATE\b/i.test(text)) {
    const update = parseBackfillUpdate(text, true);
    if (update) yield { update, lineOffset: 0 };
    return;
  }
  if (!/^WITH\b/i.test(text)) return;

  // A writable CTE starts at the beginning of its parenthesized body. The main
  // UPDATE starts after the last CTE. Each gets its own WHERE scope.
  const masked = maskSqlLiterals(text);
  const nextUpdate = /\s*\bUPDATE\b/iy;
  let depth = 0;
  let bodyStart = -1;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "(") {
      depth++;
      if (depth === 1) {
        nextUpdate.lastIndex = i + 1;
        bodyStart = nextUpdate.test(masked) ? nextUpdate.lastIndex - 6 : -1;
      }
      continue;
    }
    if (masked[i] !== ")") continue;
    depth--;
    if (depth !== 0) continue;

    if (bodyStart >= 0) {
      const update = parseBackfillUpdate(text.slice(bodyStart, i), true);
      if (update) yield { update, lineOffset: text.slice(0, bodyStart).split("\n").length - 1 };
    }
    nextUpdate.lastIndex = i + 1;
    if (nextUpdate.test(masked)) {
      const start = nextUpdate.lastIndex - 6;
      const update = parseBackfillUpdate(text.slice(start), true);
      if (update) yield { update, lineOffset: text.slice(0, start).split("\n").length - 1 };
      return;
    }
  }
}

function updateColumnFiles(update, columns) {
  if (!columns?.size || update.joinedTarget) return null;
  const origins = new Set();
  for (const assignment of splitByComma(update.setList, { bracketIdentifiers: true })) {
    const equals = maskSqlLiterals(assignment).indexOf("=");
    if (equals < 0) return null;
    const lhs = assignment.slice(0, equals).trim();
    const targets = lhs.startsWith("(") && lhs.endsWith(")")
      ? splitByComma(lhs.slice(1, -1), { bracketIdentifiers: true })
      : [lhs];
    for (const target of targets) {
      if (!PLAIN_NAME.test(target)) return null;
      const parts = qualifiedIdentifier(target).map(part => part.toLowerCase());
      const qualifier = parts.slice(0, -1).join(".");
      if (qualifier && ![update.tableParts.join("."), update.table, update.alias].some(name => name.toLowerCase() === qualifier)) return null;
      const origin = columns.get(parts.at(-1));
      if (!origin) return null;
      origins.add(origin);
    }
  }
  return origins.size ? [...origins] : null;
}

const COPY_TARGET = new RegExp(`^INSERT\\s+INTO\\s+(${SQL_NAME})(?=\\s|\\()`, "i");
const COPY_SOURCE = new RegExp(`^(${SQL_NAME})(?:\\s+(?:AS\\s+)?${SQL_IDENT})?$`, "i");
const COPY_COLUMN = new RegExp(`^(?:${SQL_IDENT}\\s*\\.\\s*)*(?:${SQL_IDENT}|\\*)$`, "i");

function sqliteTableKey(parts) {
  const names = parts.map(name => name.toLowerCase());
  return JSON.stringify(names[0] === "main" && names.length === 2 ? names.slice(1) : names);
}

function copiesWholeTable(text, from, to) {
  const target = text.match(COPY_TARGET);
  if (!target || sqliteTableKey(qualifiedIdentifier(target[1])) !== to) return false;
  const masked = maskSqlLiterals(text);
  const select = findTopLevelKeyword(masked, "SELECT", target[0].length);
  if (select < 0 || !/^\s*(?:\([^()]*\))?\s*$/.test(masked.slice(target[0].length, select))) return false;
  const source = findTopLevelKeyword(masked, "FROM", select + 6);
  if (source < 0 || ["WHERE", "LIMIT", "GROUP", "HAVING", "UNION", "EXCEPT", "INTERSECT"]
    .some(keyword => findTopLevelKeyword(masked, keyword, source + 4) >= 0)) return false;
  const columns = splitByComma(text.slice(select + 6, source));
  if (!columns.length || !columns.every(column => COPY_COLUMN.test(column))) return false;
  const order = findTopLevelKeyword(masked, "ORDER", source + 4);
  const sourceTable = text.slice(source + 4, order === -1 ? undefined : order).trim().match(COPY_SOURCE);
  return Boolean(sourceTable && sqliteTableKey(qualifiedIdentifier(sourceTable[1])) === from);
}

// A rename-first rebuild must recreate the original table, copy its rows back, and
// drop the renamed table, in that order. Keep the exact statement indexes for replay.
function renameFirstRebuilds(statements) {
  const pending = new Map();
  const renames = new Map();
  const drops = new Map();
  for (const [index, { text }] of statements.entries()) {
    const rename = text.match(ALTER_RENAME_TABLE);
    if (rename) {
      const parts = qualifiedIdentifier(rename[1]);
      const to = sqliteTableKey(parts);
      const from = sqliteTableKey([...parts.slice(0, -1), cleanSqlIdentifier(rename[2])]);
      for (const [name, rebuild] of pending) {
        if (name === to || name === from || rebuild.to === to || rebuild.to === from) pending.delete(name);
      }
      if (to !== from) pending.set(from, { to, index, created: null, copied: false });
      continue;
    }
    if (!pending.size) continue;

    const create = text.match(QUALIFIED_CREATE_TABLE);
    if (create) {
      const name = sqliteTableKey(qualifiedIdentifier(create[2]));
      const replacement = !/^CREATE\s+TEMP(?:ORARY)?\b/i.test(text) && /^\s*\(/.test(text.slice(create[0].length));
      pending.delete(name);
      for (const rebuild of pending.values()) {
        if (rebuild.to === name) {
          rebuild.created = replacement ? index : null;
          rebuild.copied = false;
        }
      }
      continue;
    }

    const drop = text.match(DROP_TABLE);
    if (drop) {
      for (const raw of splitByComma(drop[1], { bracketIdentifiers: true })) {
        const name = sqliteTableKey(qualifiedIdentifier(raw));
        const rebuild = pending.get(name);
        if (rebuild?.copied) {
          renames.set(rebuild.index, rebuild.created);
          if (!drops.has(index)) drops.set(index, new Set());
          drops.get(index).add(name);
        }
        pending.delete(name);
        for (const [source, active] of pending) {
          if (active.to === name) pending.delete(source);
        }
      }
      continue;
    }

    for (const [from, rebuild] of pending) {
      if (rebuild.created !== null && copiesWholeTable(text, from, rebuild.to)) rebuild.copied = true;
    }
  }
  return { renames, drops };
}

// T-107 (E): view names created during a replay. parseSqlFacts runs once per file with the same
// shared `entities` array, so key this registry on that array to keep view names across files in
// one replay without adding views to the facts.
const viewsByEntities = new WeakMap();

/**
 * Replays DDL statements from an SQL migration file into entities and collects statement events.
 */
export function parseSqlFacts(filePath, content, getStableId, entities, relations, sources, errors) {
  const fname = (filePath || "").split(/[\/\\]/).pop() || "";
  if (isDownMigrationFile(fname)) {
    return;
  }
  const cleanedContent = stripDbmateDownSections(content, filePath);
  const statements = splitSqlStatements(cleanedContent);
  const createdInThisFile = new Set();
  const tempTablesInThisFile = new Set();
  const createdTablesForTruncate = new Set();
  const createdSchemasForDrop = new Set();
  const createdSchemasInThisFile = new Set();
  const views = viewsByEntities.get(entities) || new Set();
  viewsByEntities.set(entities, views);
  const fileEvents = constraintEvents(statements, filePath, entities);

  // T-103: SQLite cannot alter columns, so migrations rebuild a table:
  // CREATE TABLE new_x; INSERT ...; DROP TABLE x; ALTER TABLE new_x RENAME TO x.
  // Pre-scan the file for the names each statement renames a table TO, so a DROP TABLE x
  // followed later in this file by a rename TO x is not reported as a destructive drop.
  const renameToByStmtIndex = statements.map(stmt => {
    const renames = [];
    const stmtText = String(stmt.text || "");
    const alterRename = stmtText.match(/^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([^\s,(]+)\s+RENAME\s+TO\s+([^\s;(]+)/i);
    if (alterRename) {
      renames.push({ from: cleanIdentifier(alterRename[1]).toLowerCase(), to: cleanIdentifier(alterRename[2]).toLowerCase() });
    }
    const directRename = stmtText.match(/^\s*RENAME\s+TABLE\s+([\s\S]+)$/i);
    if (directRename) {
      for (const pair of splitByComma(directRename[1])) {
        const m = pair.match(/([^\s]+)\s+TO\s+([^\s;]+)/i);
        if (m) renames.push({ from: cleanIdentifier(m[1]).toLowerCase(), to: cleanIdentifier(m[2]).toLowerCase() });
      }
    }
    return renames;
  });
  const rebuilds = renameFirstRebuilds(statements);
  const rebuiltIds = new Map();
  let stmtIndex = -1;

  // Helper maps to inspect current entities state
  const findTableEntity = (name) => entities.find(e => e.kind === "db.table" && e.name.toLowerCase() === name.toLowerCase());
  const findColumnEntity = (tbl, col) => entities.find(e => e.kind === "db.column" && e.attrs?.table?.toLowerCase() === tbl.toLowerCase() && e.attrs?.name?.toLowerCase() === col.toLowerCase());

  // Columns filled by an UPDATE earlier in this file: "add nullable, backfill, SET NOT NULL" is the safe pattern
  const backfilled = new Set();
  const wasBackfilled = (tbl, col) => backfilled.has(`${tbl}.${col}`.toLowerCase());

  for (const stmt of statements) {
    stmtIndex++;
    const text = stmt.text;
    const line = stmt.line;

    const update = parseBackfillUpdate(text);
    if (update) {
      const tbl = update.table;
      const assignments = splitByComma(update.setList);
      const lhsRe = new RegExp(`^(?:${SQL_IDENT}\\s*\\.\\s*)*(${SQL_IDENT})$`);
      const filled = [];
      for (const a of assignments) {
        const masked = maskSqlLiterals(a);
        const eqIdx = masked.indexOf("=");
        if (eqIdx === -1) continue;
        const lhs = a.slice(0, eqIdx).trim();
        const rhs = a.slice(eqIdx + 1).trim();
        const m = lhs.match(lhsRe);
        if (!m) continue;
        const col = cleanSqlIdentifier(m[1]);
        if (!col || isLiteralNullValue(rhs)) continue;
        filled.push(col);
      }
      // UPDATE ... FROM fills from another table and its WHERE is the join. That is the usual correct backfill
      // (42 of 43 extra warnings on 3,761 public migration files came from it), so it counts as complete.
      if (update.joined || update.whereClause === null || whereReachesAllNulls(update.whereClause, filled, tbl, update.alias)) {
        for (const col of filled) backfilled.add(`${tbl}.${col}`.toLowerCase());
      }
      continue;
    }

    // T-107 (E): views are not tables. Remember every view created in the replay so a later
    // DROP TABLE of that name is not reported, and CREATE MATERIALIZED VIEW produces no table facts.
    const viewMatch = text.match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i);
    if (viewMatch) {
      views.add(cleanIdentifier(viewMatch[1]).toLowerCase());
      continue;
    }

    // CREATE SCHEMA
    const createSchemaMatch = text.match(/^\s*CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:([^\s;(]+)(?:\s+AUTHORIZATION\s+[^\s;(]+)?|AUTHORIZATION\s+([^\s;(]+))/i);
    if (createSchemaMatch) {
      const rawSchema = createSchemaMatch[1] || createSchemaMatch[2];
      const sName = cleanIdentifier(rawSchema);
      if (sName) {
        createdSchemasInThisFile.add(sName.toLowerCase());
      }
      if (!/\bIF\s+NOT\s+EXISTS\b/i.test(createSchemaMatch[0])) {
        const qName = cleanQualifiedName(rawSchema);
        if (qName) {
          createdSchemasForDrop.add(qName);
        }
      }
      continue;
    }

    // 1. CREATE TABLE
    const createTableMatch = text.match(/^\s*CREATE\s+(?:(?:TEMPORARY|TEMP|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s*\(/i);
    if (createTableMatch) {
      const rawTableName = createTableMatch[1];
      const tableName = cleanIdentifier(rawTableName);
      const previousIds = rebuiltIds.get(stmtIndex);
      if (!/\bIF\s+NOT\s+EXISTS\b/i.test(createTableMatch[0])) {
        const qName = cleanQualifiedName(rawTableName);
        if (qName) {
          createdTablesForTruncate.add(qName);
        }
      }
      // T-107 (A): a TEMP/TEMPORARY table lives only for this file's session. It never becomes
      // part of the replayed schema, and dropping it is not a destructive schema change.
      if (/^\s*CREATE\s+(?:TEMPORARY|TEMP)\s+TABLE\b/i.test(text)) {
        tempTablesInThisFile.add(tableName.toLowerCase());
        continue;
      }
      const hasIfNotExists = /\bIF\s+NOT\s+EXISTS\b/i.test(createTableMatch[0]);
      // T-192 (A): IF NOT EXISTS on a table the replay already holds is a no-op, not a creation.
      if (!(hasIfNotExists && !createdInThisFile.has(tableName.toLowerCase()) && findTableEntity(tableName))) {
        createdInThisFile.add(tableName.toLowerCase());
      }

      const openIdx = text.indexOf("(", createTableMatch.index + createTableMatch[0].length - 1);
      let depth = 0;
      let closeIdx = -1;
      for (let i = openIdx; i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")") {
          depth--;
          if (depth === 0) {
            closeIdx = i;
            break;
          }
        }
      }

      if (closeIdx !== -1) {
        const body = text.slice(openIdx + 1, closeIdx);
        const elements = splitByComma(body);

        // Remove previous table if re-created
        const existingTblIdx = entities.findIndex(e => e.kind === "db.table" && e.name.toLowerCase() === tableName.toLowerCase());
        if (existingTblIdx !== -1) entities.splice(existingTblIdx, 1);

        const tableSource = { file: filePath, line };
        entities.push({
          kind: "db.table",
          id: previousIds?.table ?? getStableId("db.table", tableName, tableSource),
          name: tableName,
          source: tableSource,
          attrs: { name: tableName }
        });

        const tableColumns = [];
        const tablePks = new Set();
        const tableUniques = new Set();

        for (const el of elements) {
          const trimmed = el.trim();
          if (/^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.test(trimmed)) {
            const m = trimmed.match(/PRIMARY\s+KEY\s*\(([^)]+)\)/i);
            if (m) {
              m[1].split(",").map(cleanIdentifier).filter(Boolean).forEach(c => tablePks.add(c.toLowerCase()));
            }
          } else if (/^(?:CONSTRAINT\s+\S+\s+)?UNIQUE\b(?:\s+(?:KEY|INDEX))?\s*(?:\S+\s*)?\(([^)]+)\)/i.test(trimmed)) {
            const m = trimmed.match(/UNIQUE(?:\s+(?:KEY|INDEX))?\s*(?:\S+\s*)?\(([^)]+)\)/i);
            if (m) {
              const cols = m[1].split(",").map(cleanIdentifier).filter(Boolean);
              if (cols.length === 1) tableUniques.add(cols[0].toLowerCase());
            }
          } else if (/^(?:FOREIGN\s+KEY|CHECK|KEY|INDEX)\b/i.test(trimmed)) {
            // Ignore other constraints
          } else {
            const col = parseColumnDef(trimmed);
            if (col) tableColumns.push(col);
          }
        }

        for (const col of tableColumns) {
          const isPk = col.primaryKey || tablePks.has(col.name.toLowerCase());
          const isUnique = col.unique || tableUniques.has(col.name.toLowerCase());
          const notNull = col.notNull || isPk;
          const colSource = { file: filePath, line };

          entities.push({
            kind: "db.column",
            id: previousIds?.columns.get(col.name.toLowerCase()) ?? getStableId("db.column", `${tableName}.${col.name}`, colSource),
            name: col.name,
            source: colSource,
            attrs: {
              table: tableName,
              name: col.name,
              type: col.type,
              notNull,
              hasDefault: col.hasDefault,
              primaryKey: isPk,
              unique: isUnique
            }
          });
        }
      }
      continue;
    }

    // T-107 (A): CREATE TEMP TABLE x AS SELECT ... has no column list, so the CREATE TABLE regex
    // above does not see it. Record it as a temp table only; it produces no table/column facts.
    const createTempAsMatch = text.match(/^\s*CREATE\s+(?:TEMPORARY|TEMP)\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s+AS\b/i);
    if (createTempAsMatch) {
      tempTablesInThisFile.add(cleanIdentifier(createTempAsMatch[1]).toLowerCase());
      if (!/\bIF\s+NOT\s+EXISTS\b/i.test(createTempAsMatch[0])) {
        const qName = cleanQualifiedName(createTempAsMatch[1]);
        if (qName) {
          createdTablesForTruncate.add(qName);
        }
      }
      continue;
    }

    const dropViewMatch = text.match(/^\s*DROP\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?\s*$/i);
    if (dropViewMatch) {
      for (const name of splitByComma(dropViewMatch[1], { bracketIdentifiers: true })) {
        views.delete(cleanIdentifier(name).toLowerCase());
      }
      continue;
    }

    // 2. DROP TABLE
    const dropTableMatch = text.match(DROP_TABLE);
    if (dropTableMatch) {
      const rawTables = splitByComma(dropTableMatch[1], { bracketIdentifiers: true });
      for (const rt of rawTables) {
        const tName = cleanIdentifier(rt);
        if (!tName) continue;
        const tLower = tName.toLowerCase();

        // Remove from entities
        const tIdx = entities.findIndex(e => e.kind === "db.table" && e.name.toLowerCase() === tLower);
        if (tIdx !== -1) entities.splice(tIdx, 1);

        for (let idx = entities.length - 1; idx >= 0; idx--) {
          if (entities[idx].kind === "db.column" && entities[idx].attrs?.table?.toLowerCase() === tLower) {
            entities.splice(idx, 1);
          }
        }

        // T-103: a later rename of another table TO this name in the same file is the SQLite
        // table-rebuild idiom; the replayed result is the new table under the old name.
        // T-192 (B): not when that table was created empty in this file and never filled first.
        const rebuildRenameLater = renameToByStmtIndex.some((renames, idx) => {
          if (idx <= stmtIndex) return false;
          return renames.some(ren => {
            if (ren.to !== tLower) return false;
            if (!createdInThisFile.has(ren.from)) return true;
            const filledBeforeDrop = statements.slice(0, stmtIndex).some(s => sqlFillsTable(s.text, ren.from));
            return filledBeforeDrop;
          });
        });

        // FP3: a table created and dropped in the same migration produces no drop finding
        if (!createdInThisFile.has(tLower) && !tempTablesInThisFile.has(tLower) && !views.has(tLower) && !rebuildRenameLater
            && !rebuilds.drops.get(stmtIndex)?.has(sqliteTableKey(qualifiedIdentifier(rt)))) {
          fileEvents.push({
            type: "sql.drop_table",
            entityId: `db.table:${tName}`,
            kind: "db.table",
            before: tName,
            source: { file: filePath, line },
            message: `Table '${tName}' was dropped`
          });
        }
      }
      continue;
    }

    // DROP SCHEMA
    const dropSchemaMatch = text.match(/^\s*DROP\s+SCHEMA\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?\s*$/i);
    if (dropSchemaMatch) {
      const rawSchemas = dropSchemaMatch[1].split(",");
      for (const rs of rawSchemas) {
        const sName = cleanIdentifier(rs);
        if (!sName) continue;
        const qName = cleanQualifiedName(rs);
        if (!createdSchemasForDrop.has(qName)) {
          fileEvents.push({
            type: "sql.drop_schema",
            entityId: `db.schema:${sName}`,
            kind: "db.schema",
            before: sName,
            source: { file: filePath, line },
            message: `Schema '${sName}' was dropped`
          });
        }
      }
      continue;
    }

    // DROP DATABASE
    const dropDbMatch = text.match(/^\s*DROP\s+DATABASE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)\s*$/i);
    if (dropDbMatch) {
      const dbName = cleanIdentifier(dropDbMatch[1]);
      if (dbName) {
        fileEvents.push({
          type: "sql.drop_database",
          entityId: `db.database:${dbName}`,
          kind: "db.database",
          before: dbName,
          source: { file: filePath, line },
          message: `Database '${dbName}' was dropped`
        });
      }
      continue;
    }

    // TRUNCATE
    const truncateMatch = text.match(/^\s*TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([\s\S]+?)(?:\s+(?:RESTART|CONTINUE)\s+IDENTITY)?(?:\s+(?:CASCADE|RESTRICT))?\s*$/i);
    if (truncateMatch) {
      const rawTables = splitByComma(truncateMatch[1], { bracketIdentifiers: true });
      for (const rt of rawTables) {
        const tName = cleanIdentifier(rt);
        if (!tName) continue;
        const qName = cleanQualifiedName(rt);
        if (!createdTablesForTruncate.has(qName)) {
          fileEvents.push({
            type: "sql.truncate",
            entityId: `db.table:${tName}`,
            kind: "db.table",
            before: tName,
            source: { file: filePath, line },
            message: `Table '${tName}' was truncated (all rows deleted)`
          });
        }
      }
      continue;
    }

    // DELETE FROM without its own WHERE
    const deleteAllMatch = text.match(/^\s*DELETE\s+FROM\s+(?:ONLY\s+)?("[^"]+"|`[^`]+`|[^\s;(]+)/i);
    if (deleteAllMatch) {
      const masked = maskSqlLiterals(text);
      if (!hasOwnWhere(masked, deleteAllMatch[0].length, masked.length)) {
        const rawTableName = deleteAllMatch[1];
        const tableName = cleanIdentifier(rawTableName);
        if (tableName) {
          fileEvents.push({
            type: "sql.delete_all",
            entityId: `db.table:${tableName}`,
            kind: "db.table",
            before: tableName,
            source: { file: filePath, line },
            message: `All rows of table '${tableName}' are deleted (DELETE without WHERE)`
          });
        }
      }
      continue;
    }

    // T-192 (C): DELETE inside a WITH statement (CTE or main statement).
    if (/^\s*WITH\b/i.test(text)) {
      const masked = maskSqlLiterals(text);
      const deleteRe = /\bDELETE\s+FROM\b/gi;
      let delMatch;
      while ((delMatch = deleteRe.exec(masked)) !== null) {
        const delIdx = delMatch.index;
        let ownDepth = 0;
        for (let k = 0; k < delIdx; k++) {
          if (masked[k] === "(") ownDepth++;
          else if (masked[k] === ")") ownDepth--;
        }
        // DELETE's text runs to the closing parenthesis that encloses it, or to the statement end.
        let end = masked.length;
        let depth = ownDepth;
        for (let k = delIdx; k < masked.length; k++) {
          if (masked[k] === "(") depth++;
          else if (masked[k] === ")") {
            depth--;
            if (depth < ownDepth) {
              end = k;
              break;
            }
          }
        }
        const seg = masked.slice(delIdx, end);
        const headMatch = text.slice(delIdx).match(/^DELETE\s+FROM\s+(?:ONLY\s+)?("[^"]+"|`[^`]+`|[^\s;(]+)/i);
        if (!headMatch) continue;
        if (hasOwnWhere(seg, headMatch[0].length, seg.length)) continue;
        const tableName = cleanIdentifier(headMatch[1]);
        if (!tableName) continue;
        const lineOffset = (text.slice(0, delIdx).match(/\n/g) || []).length;
        fileEvents.push({
          type: "sql.delete_all",
          entityId: `db.table:${tableName}`,
          kind: "db.table",
          before: tableName,
          source: { file: filePath, line: line + lineOffset },
          message: `All rows of table '${tableName}' are deleted (DELETE without WHERE)`
        });
      }
      continue;
    }

    // 3. ALTER TABLE
    const alterTableMatch = text.match(/^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([^\s,(]+)\s+([\s\S]+)$/i);
    if (alterTableMatch) {
      const rawTableName = alterTableMatch[1];
      const tableName = cleanIdentifier(rawTableName);
      const actionBody = alterTableMatch[2];
      const actions = splitByComma(actionBody);

      for (const action of actions) {
        const act = action.trim();

        // Projections (ClickHouse): ADD / DROP / MATERIALIZE / CLEAR PROJECTION are projections (no column fact, no drop event)
        if (/^(?:ADD|DROP|MATERIALIZE|CLEAR)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?PROJECTION\b/i.test(act)) {
          continue;
        }

        // A. ADD COLUMN
        const addColMatch = act.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i);
        // ADD CONSTRAINT / PRIMARY KEY / FOREIGN KEY / UNIQUE / CHECK / INDEX / KEY are not columns (explicit ADD COLUMN always is)
        const addsColumn = /^ADD\s+COLUMN\b/i.test(act) ||
          !/^ADD\s+(?:CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|INDEX|KEY|FULLTEXT|SPATIAL|PARTITION|PROJECTION)\b/i.test(act);
        if (addColMatch && addsColumn) {
          const col = parseColumnDef(addColMatch[1]);
          if (col) {
            if (col.notNull && !col.hasDefault) {
              fileEvents.push({
                type: "sql.not_null_without_default",
                entityId: `db.column:${tableName}.${col.name}`,
                kind: "db.column",
                after: "NOT NULL",
                source: { file: filePath, line },
                message: `Column '${tableName}.${col.name}' was added as NOT NULL without DEFAULT`
              });
            }
            const colSource = { file: filePath, line };
            entities.push({
              kind: "db.column",
              id: getStableId("db.column", `${tableName}.${col.name}`, colSource),
              name: col.name,
              source: colSource,
              attrs: {
                table: tableName,
                name: col.name,
                type: col.type,
                notNull: col.notNull,
                hasDefault: col.hasDefault,
                primaryKey: col.primaryKey,
                unique: col.unique
              }
            });
          }
          continue;
        }

        // B. DROP COLUMN (only when the word after DROP is not a keyword)
        // Keywords after DROP that are NOT columns: CONSTRAINT, INDEX, KEY, PRIMARY, FOREIGN, CHECK, DEFAULT, NOT, PARTITION, PROJECTION
        const hasExplicitColumn = /^DROP\s+COLUMN\b/i.test(act);
        const dropColMatch = act.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([^\s,(]+)/i);
        if (dropColMatch) {
          const droppedWord = dropColMatch[1].trim().toUpperCase();
          const isNonColumnKeyword = [
            "CONSTRAINT", "INDEX", "KEY", "PRIMARY", "FOREIGN",
            "CHECK", "DEFAULT", "NOT", "PARTITION", "PROJECTION"
          ].includes(droppedWord);
          const isColumnDrop = hasExplicitColumn || !isNonColumnKeyword;
          if (isColumnDrop) {
            const colName = cleanIdentifier(dropColMatch[1]);
            const existingIdx = entities.findIndex(
              e => e.kind === "db.column" && e.attrs?.table?.toLowerCase() === tableName.toLowerCase() && e.attrs?.name?.toLowerCase() === colName.toLowerCase()
            );
            if (existingIdx !== -1) {
              entities.splice(existingIdx, 1);
            }
            fileEvents.push({
              type: "sql.drop_column",
              entityId: `db.column:${tableName}.${colName}`,
              kind: "db.column",
              before: `${tableName}.${colName}`,
              source: { file: filePath, line },
              message: `Column '${tableName}.${colName}' was dropped`
            });
          }
          continue;
        }

        // C. RENAME COLUMN
        const renameColMatch = act.match(/^RENAME\s+(?:COLUMN\s+)?([^\s]+)\s+TO\s+([^\s]+)/i);
        if (renameColMatch) {
          const oldCol = cleanIdentifier(renameColMatch[1]);
          const newCol = cleanIdentifier(renameColMatch[2]);
          const existing = findColumnEntity(tableName, oldCol);
          if (existing) {
            existing.name = newCol;
            existing.attrs.name = newCol;
            existing.id = `db.column:${tableName}.${newCol}`;
            existing.source = { file: filePath, line };
          }
          fileEvents.push({
            type: "sql.rename",
            entityId: `db.column:${tableName}.${newCol}`,
            kind: "db.column",
            before: `${tableName}.${oldCol}`,
            after: `${tableName}.${newCol}`,
            source: { file: filePath, line },
            message: `Column '${tableName}.${oldCol}' was renamed to '${newCol}'`
          });
          continue;
        }

        // D. RENAME TABLE (ALTER TABLE tbl RENAME TO newTbl)
        const renameTableMatch = act.match(/^RENAME\s+TO\s+([^\s]+)/i);
        if (renameTableMatch) {
          const newTableName = cleanIdentifier(renameTableMatch[1]);
          const tblEnt = findTableEntity(tableName);
          if (rebuilds.renames.has(stmtIndex)) {
            // The replay ID registry remembers the original IDs. Reuse them for the
            // replacement so retained columns match their counterparts in the base.
            const columns = new Map(entities
              .filter(e => e.kind === "db.column" && e.attrs?.table?.toLowerCase() === tableName.toLowerCase())
              .map(e => [e.name.toLowerCase(), e.id]));
            rebuiltIds.set(rebuilds.renames.get(stmtIndex), { table: tblEnt?.id, columns });
          }
          if (tblEnt) {
            tblEnt.name = newTableName;
            tblEnt.attrs.name = newTableName;
            tblEnt.id = `db.table:${newTableName}`;
            tblEnt.source = { file: filePath, line };
          }
          for (const ent of entities) {
            if (ent.kind === "db.column" && ent.attrs?.table?.toLowerCase() === tableName.toLowerCase()) {
              ent.attrs.table = newTableName;
              ent.id = `db.column:${newTableName}.${ent.name}`;
              ent.source = { file: filePath, line };
            }
          }
          if (rebuilds.renames.has(stmtIndex)) continue;
          fileEvents.push({
            type: "sql.rename",
            entityId: `db.table:${newTableName}`,
            kind: "db.table",
            before: tableName,
            after: newTableName,
            source: { file: filePath, line },
            message: `Table '${tableName}' was renamed to '${newTableName}'`
          });
          continue;
        }

        // E. Postgres ALTER [COLUMN] colName TYPE
        const alterColTypeMatch = act.match(/^ALTER\s+(?:COLUMN\s+)?([^\s]+)\s+(?:SET\s+DATA\s+)?TYPE\s+([^,]+?)(?:\s+USING\b.*)?$/i);
        if (alterColTypeMatch) {
          const colName = cleanIdentifier(alterColTypeMatch[1]);
          const newType = alterColTypeMatch[2].trim().toLowerCase();
          const existing = findColumnEntity(tableName, colName);
          if (existing) {
            const oldType = existing.attrs.type;
            if (isTypeNarrowed(oldType, newType)) {
              fileEvents.push({
                type: "sql.type_narrowed",
                entityId: existing.id,
                kind: "db.column",
                before: oldType,
                after: newType,
                source: { file: filePath, line },
                message: `Column '${tableName}.${colName}' type narrowed from '${oldType}' to '${newType}'`
              });
            }
            existing.attrs.type = newType;
            existing.source = { file: filePath, line };
          }
          continue;
        }

        // F. Postgres ALTER [COLUMN] colName SET NOT NULL
        const setNotNullMatch = act.match(/^ALTER\s+(?:COLUMN\s+)?([^\s]+)\s+SET\s+NOT\s+NULL/i);
        if (setNotNullMatch) {
          const colName = cleanIdentifier(setNotNullMatch[1]);
          const existing = findColumnEntity(tableName, colName);
          if (existing) {
            existing.attrs.notNull = true;
            existing.source = { file: filePath, line };
          }
          if (!wasBackfilled(tableName, colName)) {
            fileEvents.push({
              type: "sql.not_null_without_default",
              entityId: `db.column:${tableName}.${colName}`,
              kind: "db.column",
              after: "NOT NULL",
              source: { file: filePath, line },
              message: `Column '${tableName}.${colName}' was set to NOT NULL`
            });
          }
          continue;
        }

        // G. Postgres ALTER [COLUMN] colName DROP NOT NULL
        const dropNotNullMatch = act.match(/^ALTER\s+(?:COLUMN\s+)?([^\s]+)\s+DROP\s+NOT\s+NULL/i);
        if (dropNotNullMatch) {
          const colName = cleanIdentifier(dropNotNullMatch[1]);
          const existing = findColumnEntity(tableName, colName);
          if (existing) {
            existing.attrs.notNull = false;
            existing.source = { file: filePath, line };
          }
          continue;
        }

        // H. Postgres ALTER [COLUMN] colName SET/DROP DEFAULT
        const setDefaultMatch = act.match(/^ALTER\s+(?:COLUMN\s+)?([^\s]+)\s+SET\s+DEFAULT/i);
        if (setDefaultMatch) {
          const colName = cleanIdentifier(setDefaultMatch[1]);
          const existing = findColumnEntity(tableName, colName);
          if (existing) {
            existing.attrs.hasDefault = true;
            existing.source = { file: filePath, line };
          }
          continue;
        }
        const dropDefaultMatch = act.match(/^ALTER\s+(?:COLUMN\s+)?([^\s]+)\s+DROP\s+DEFAULT/i);
        if (dropDefaultMatch) {
          const colName = cleanIdentifier(dropDefaultMatch[1]);
          const existing = findColumnEntity(tableName, colName);
          if (existing) {
            existing.attrs.hasDefault = false;
            existing.source = { file: filePath, line };
          }
          continue;
        }

        // I. MySQL MODIFY [COLUMN] colDef
        const modifyMatch = act.match(/^MODIFY\s+(?:COLUMN\s+)?([\s\S]+)$/i);
        if (modifyMatch) {
          const col = parseColumnDef(modifyMatch[1]);
          if (col) {
            const existing = findColumnEntity(tableName, col.name);
            if (existing) {
              const oldType = existing.attrs.type;
              if (isTypeNarrowed(oldType, col.type)) {
                fileEvents.push({
                  type: "sql.type_narrowed",
                  entityId: existing.id,
                  kind: "db.column",
                  before: oldType,
                  after: col.type,
                  source: { file: filePath, line },
                  message: `Column '${tableName}.${col.name}' type narrowed from '${oldType}' to '${col.type}'`
                });
              }
              if (col.notNull && !existing.attrs.notNull && !col.hasDefault && !existing.attrs.hasDefault && !wasBackfilled(tableName, col.name)) {
                fileEvents.push({
                  type: "sql.not_null_without_default",
                  entityId: existing.id,
                  kind: "db.column",
                  after: "NOT NULL",
                  source: { file: filePath, line },
                  message: `Column '${tableName}.${col.name}' was set to NOT NULL`
                });
              }
              existing.attrs.type = col.type;
              existing.attrs.notNull = col.notNull;
              existing.attrs.hasDefault = col.hasDefault;
              existing.source = { file: filePath, line };
            }
          }
          continue;
        }

        // J. MySQL CHANGE [COLUMN] oldCol newColDef
        const changeMatch = act.match(/^CHANGE\s+(?:COLUMN\s+)?([^\s]+)\s+([\s\S]+)$/i);
        if (changeMatch) {
          const oldCol = cleanIdentifier(changeMatch[1]);
          const col = parseColumnDef(changeMatch[2]);
          if (col) {
            const isRename = oldCol.toLowerCase() !== col.name.toLowerCase();
            if (isRename) {
              fileEvents.push({
                type: "sql.rename",
                entityId: `db.column:${tableName}.${col.name}`,
                kind: "db.column",
                before: `${tableName}.${oldCol}`,
                after: `${tableName}.${col.name}`,
                source: { file: filePath, line },
                message: `Column '${tableName}.${oldCol}' was renamed to '${col.name}'`
              });
            }
            const existing = findColumnEntity(tableName, oldCol);
            if (existing) {
              const oldType = existing.attrs.type;
              if (isTypeNarrowed(oldType, col.type)) {
                fileEvents.push({
                  type: "sql.type_narrowed",
                  entityId: `db.column:${tableName}.${col.name}`,
                  kind: "db.column",
                  before: oldType,
                  after: col.type,
                  source: { file: filePath, line },
                  message: `Column '${tableName}.${col.name}' type narrowed from '${oldType}' to '${col.type}'`
                });
              }
              if (col.notNull && !existing.attrs.notNull && !col.hasDefault && !existing.attrs.hasDefault && !wasBackfilled(tableName, col.name)) {
                fileEvents.push({
                  type: "sql.not_null_without_default",
                  entityId: `db.column:${tableName}.${col.name}`,
                  kind: "db.column",
                  after: "NOT NULL",
                  source: { file: filePath, line },
                  message: `Column '${tableName}.${col.name}' was set to NOT NULL`
                });
              }
              existing.name = col.name;
              existing.id = `db.column:${tableName}.${col.name}`;
              existing.attrs.name = col.name;
              existing.attrs.type = col.type;
              existing.attrs.notNull = col.notNull;
              existing.attrs.hasDefault = col.hasDefault;
              existing.source = { file: filePath, line };
            }
          }
          continue;
        }
      }
      continue;
    }

    // 4. MySQL RENAME TABLE old TO new
    const renameTableDirect = text.match(/^\s*RENAME\s+TABLE\s+([\s\S]+)$/i);
    if (renameTableDirect) {
      const pairs = splitByComma(renameTableDirect[1]);
      for (const pair of pairs) {
        const m = pair.match(/([^\s]+)\s+TO\s+([^\s]+)/i);
        if (m) {
          const oldT = cleanIdentifier(m[1]);
          const newT = cleanIdentifier(m[2]);
          const tblEnt = findTableEntity(oldT);
          if (tblEnt) {
            tblEnt.name = newT;
            tblEnt.attrs.name = newT;
            tblEnt.id = `db.table:${newT}`;
            tblEnt.source = { file: filePath, line };
          }
          for (const ent of entities) {
            if (ent.kind === "db.column" && ent.attrs?.table?.toLowerCase() === oldT.toLowerCase()) {
              ent.attrs.table = newT;
              ent.id = `db.column:${newT}.${ent.name}`;
              ent.source = { file: filePath, line };
            }
          }
          fileEvents.push({
            type: "sql.rename",
            entityId: `db.table:${newT}`,
            kind: "db.table",
            before: oldT,
            after: newT,
            source: { file: filePath, line },
            message: `Table '${oldT}' was renamed to '${newT}'`
          });
        }
      }
      continue;
    }

    // 5. CREATE [UNIQUE] INDEX [CONCURRENTLY]
    const createIndexMatch = text.match(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(\bCONCURRENTLY\b\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:\S+\s+)?ON\s+(?:ONLY\s+)?([^\s(]+)/i);
    if (createIndexMatch) {
      const hasConcurrently = Boolean(createIndexMatch[1]);
      const rawTableName = createIndexMatch[2];
      const tableName = cleanIdentifier(rawTableName);
      const isExistingTable = !createdInThisFile.has(tableName.toLowerCase()) && Boolean(findTableEntity(tableName));

      if (!hasConcurrently && isExistingTable && isPostgresMigrationFile(filePath)) {
        fileEvents.push({
          type: "sql.index_without_concurrently",
          entityId: `db.table:${tableName}`,
          kind: "db.table",
          source: { file: filePath, line },
          message: `Index on table '${tableName}' created without CONCURRENTLY`
        });
      }
      continue;
    }
  }

  sources.push({
    path: filePath,
    kind: "Database",
    entityCount: entities.filter(e => e.source?.file === filePath).length,
    content,
    events: fileEvents
  });
}

/**
 * T-103: CONCURRENTLY is PostgreSQL-only. A migration is clearly not PostgreSQL when its path has a
 * mysql/mariadb/sqlite segment, or when the Prisma migrations root's migration_lock.toml says so.
 */
function isPostgresMigrationFile(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  if (norm.split("/").some(seg => seg === "mysql" || seg === "mariadb" || seg === "sqlite")) return false;
  const prismaMatch = norm.match(/^(.*?migrations)\/[^/]+\/migration\.sql$/);
  if (prismaMatch) {
    try {
      const lock = readFileSync(`${prismaMatch[1]}/migration_lock.toml`, "utf8");
      const provider = lock.match(/provider\s*=\s*["']([^"']+)["']/i);
      if (provider) {
        const p = provider[1].toLowerCase();
        if (p === "mysql" || p === "sqlite") return false;
      }
    } catch {
      // Lock file not readable from here: skip this part of the check.
    }
  }
  return true;
}

export function normalizeMigrationContent(content = "") {
  return String(content || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n+$/, "");
}

function getMigrationVersionPrefix(filePath) {
  const norm = (filePath || "").replace(/\\/g, "/");
  const filename = norm.split("/").pop();
  const flywayMatch = filename.match(/^([vVuU]\d+(?:[._]\d+)*)__/);
  if (flywayMatch) return flywayMatch[1].toUpperCase();
  const prismaMatch = norm.match(/migrations\/([^\/]+)\/migration\.sql$/i);
  if (prismaMatch) return prismaMatch[1];
  const numMatch = filename.match(/^(\d+)/);
  if (numMatch) return numMatch[1];
  return null;
}

function gooseStep(source) {
  const path = source.path.replace(/\\/g, "/");
  if (/(?:^|\/)prisma\/migrations\//i.test(path)) return null;
  const version = path.split("/").pop().match(/^(\d+)_.+\.sql$/i)?.[1];
  const content = normalizeMigrationContent(source.content);
  if (!version || !/^[ \t]*--[ \t]*\+goose[ \t]+Up[ \t]*$/m.test(content)) return null;
  return JSON.stringify([path.slice(0, path.lastIndexOf("/")), version, content]);
}

/**
 * A `LATEST.sql` beside the steps shows the present full schema for new installs, so changing it rewrites no history.
 * A numbered folder below the migrations folder is a step (`2024_x/latest.sql`, `v2/`), so the file stays a step there.
 * `schema.sql` is not included: many projects run that file itself as their only migration.
 */
function isSchemaSnapshot(filePath) {
  const parts = filePath.toLowerCase().split("/");
  if (parts.pop() !== "latest.sql") return false;
  const root = parts.findLastIndex((s) => /^(migrations?|migrate|flyway|drizzle)$/.test(s));
  return !parts.slice(root + 1).some((s) => /^v?\d/.test(s));
}

/**
 * Diffs facts between base and head states for SQL migrations:
 * - Emits sql.migration_edited for modified migrations in head
 * - Emits sql.migration_edited for deleted or renamed migrations in head (history rewrite)
 * - Emits statement-level events for new migration files and for statements added to edited ones
 * - Emits normal db.* facts diff (field_removed, type_changed, made_required)
 */
export function diffSqlFacts(base = {}, head = {}, events = [], isTruncated = false) {
  const baseSources = (base.sources || []).filter(s => isSqlMigrationCandidate(s.path));
  const headSources = (head.sources || []).filter(s => isSqlMigrationCandidate(s.path));

  const baseMap = new Map(baseSources.map(s => [s.path, s]));
  const headMap = new Map(headSources.map(s => [s.path, s]));
  const gitRenames = head._renames || base._renames || new Map();

  // An unchanged down.sql that just got its up.sql is now a rollback file, not a deleted migration.
  const missingInHead = baseSources.filter(b => !headMap.has(b.path) && head._pairedRollbacks?.get(b.path) !== b.content);
  const newInHead = headSources.filter(h => !baseMap.has(h.path));

  const renamePairings = new Map(); // headPath -> baseSrc
  const pairedBasePaths = new Set();
  const pairedHeadPaths = new Set();

  const getDir = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");

  // Reserve unchanged goose steps before the generic content matcher can pair
  // two identical files that have different migration numbers.
  const gooseBase = new Map();
  const gooseLabelChanges = new Set();
  for (const b of missingInHead) {
    const key = gooseStep(b);
    if (key) gooseBase.set(key, b);
  }
  for (const h of newInHead) {
    const key = gooseStep(h);
    const b = gooseBase.get(key);
    if (!b) continue;
    renamePairings.set(h.path, b);
    pairedBasePaths.add(b.path);
    pairedHeadPaths.add(h.path);
    gooseLabelChanges.add(h.path);
    gooseBase.delete(key);
  }

  // Pair renames between missingInHead and newInHead
  for (const h of newInHead) {
    if (pairedHeadPaths.has(h.path)) continue;
    let matchedBase = null;

    // 1. Git explicit rename match
    if (gitRenames.has(h.path)) {
      const oldP = gitRenames.get(h.path);
      matchedBase = missingInHead.find(b => b.path === oldP && !pairedBasePaths.has(b.path));
    }

    // 2. Normalized content match in the same directory (or across directories)
    if (!matchedBase) {
      const hNorm = normalizeMigrationContent(h.content);
      matchedBase = missingInHead.find(
        b => !pairedBasePaths.has(b.path) &&
             getDir(b.path) === getDir(h.path) &&
             normalizeMigrationContent(b.content) === hNorm
      );
      if (!matchedBase) {
        matchedBase = missingInHead.find(
          b => !pairedBasePaths.has(b.path) &&
               normalizeMigrationContent(b.content) === hNorm
        );
      }
    }

    // 3. Migration version prefix match in the same directory
    if (!matchedBase) {
      const hVer = getMigrationVersionPrefix(h.path);
      if (hVer) {
        matchedBase = missingInHead.find(
          b => !pairedBasePaths.has(b.path) &&
               getDir(b.path) === getDir(h.path) &&
               getMigrationVersionPrefix(b.path) === hVer
        );
      }
    }

    // 4. Single file renamed in same directory
    if (!matchedBase && missingInHead.filter(b => !pairedBasePaths.has(b.path) && getDir(b.path) === getDir(h.path)).length === 1 &&
        newInHead.filter(nh => !pairedHeadPaths.has(nh.path) && getDir(nh.path) === getDir(h.path)).length === 1) {
      matchedBase = missingInHead.find(b => !pairedBasePaths.has(b.path) && getDir(b.path) === getDir(h.path));
    }

    if (matchedBase) {
      renamePairings.set(h.path, matchedBase);
      pairedBasePaths.add(matchedBase.path);
      pairedHeadPaths.add(h.path);
    }
  }

  // 1. Separate folder moves (identical content across folders) from individual renames
  const folderMoves = new Map();
  const individualRenames = [];

  for (const [hPath, bSrc] of renamePairings.entries()) {
    const isIdentical = normalizeMigrationContent(bSrc.content) === normalizeMigrationContent(headMap.get(hPath).content);
    const fromDir = getDir(bSrc.path);
    const toDir = getDir(hPath);

    if (isIdentical && fromDir !== toDir) {
      const key = `${fromDir}\0${toDir}`;
      if (!folderMoves.has(key)) {
        folderMoves.set(key, { fromDir, toDir, files: [] });
      }
      folderMoves.get(key).files.push({ hPath, bSrc });
    } else if (!gooseLabelChanges.has(hPath)) {
      individualRenames.push({ hPath, bSrc });
    }
  }

  // Folder moves with identical content emit one soft event per folder
  for (const { fromDir, toDir, files } of folderMoves.values()) {
    const count = files.length;
    events.push({
      type: "sql.migrations_moved",
      entityId: `sql.migrations:${toDir}`,
      kind: "sql.migrations",
      count,
      before: fromDir,
      after: toDir,
      source: { file: toDir, line: 1 },
      message: `${count} migrations moved from ${fromDir} to ${toDir}`
    });
  }

  // Renames with changed content (or non-folder renames) stay hard sql.migration_edited
  for (const { hPath, bSrc } of individualRenames) {
    events.push({
      type: "sql.migration_edited",
      entityId: `sql.migration:${hPath}`,
      kind: "sql.migration",
      before: bSrc.content,
      after: headMap.get(hPath).content,
      source: { file: hPath, line: 1 },
      message: `Migration file '${hPath}' was renamed from '${bSrc.path}' after being applied (history rewrite)`
    });
  }

  // 2. Emits sql.migration_edited for deleted applied migrations
  for (const bSrc of missingInHead) {
    if (!pairedBasePaths.has(bSrc.path) && !isSchemaSnapshot(bSrc.path)) {
      events.push({
        type: "sql.migration_edited",
        entityId: `sql.migration:${bSrc.path}`,
        kind: "sql.migration",
        before: bSrc.content,
        after: null,
        source: { file: bSrc.path, line: 1 },
        message: `Migration file '${bSrc.path}' was deleted after being applied (history rewrite)`
      });
    }
  }

  // The same for one that could not be read (size, binary): its name is enough.
  const inHead = new Set([...headMap.keys(), ...(head.skipped || []).map(s => s.path), ...[...gitRenames].map(([, from]) => from)]);
  for (const { path, reason, folderSkip, coverageOnly, noticeOnly } of base.skipped || []) {
    if (folderSkip || coverageOnly || noticeOnly || inHead.has(path) || !isSqlMigrationCandidate(path) || isSchemaSnapshot(path)) continue;
    events.push({
      type: "sql.migration_edited",
      entityId: `sql.migration:${path}`,
      kind: "sql.migration",
      before: reason,
      after: null,
      source: { file: path, line: 1 },
      message: `Migration file '${path}' was deleted after being applied (history rewrite)`
    });
  }

  // 3. Emits sql.migration_edited for in-place edited migrations (normalizing CRLF to LF)
  // Editing an R__*.sql file is not sql-no-migration-edited (Flyway re-runs them by design)
  for (const [path, headSrc] of headMap.entries()) {
    if (baseMap.has(path)) {
      const baseSrc = baseMap.get(path);
      if (normalizeMigrationContent(baseSrc.content) !== normalizeMigrationContent(headSrc.content)) {
        const fname = path.split("/").pop();
        const isRepeatable = /^r__.*\.sql$/i.test(fname);
        if (!isRepeatable && !isSchemaSnapshot(path)) {
          events.push({
            type: "sql.migration_edited",
            entityId: `sql.migration:${path}`,
            kind: "sql.migration",
            before: baseSrc.content,
            after: headSrc.content,
            source: { file: path, line: 1 },
            message: `Migration file '${path}' was edited after being applied (history rewrite)`
          });
        }
      }
    }
  }

  // 4. Statement-level events: every statement of a new migration; for an edited/renamed migration only the statements
  //    the edit added (a DROP COLUMN slipped into an applied file), not the ones already there in base.
  //    For Flyway repeatable (R__*.sql) files, statements are judged as new statements.
  // A table that one new migration creates holds no data yet when a later new one drops or trims it.
  const bornHere = new Map();
  if (!isTruncated) {
    const known = new Set((base.entities || []).filter(e => e.kind === "db.table").map(e => e.name.toLowerCase()));
    for (const h of newInHead) {
      if (renamePairings.has(h.path)) continue;
      for (const { text } of splitSqlStatements(stripDbmateDownSections(h.content, h.path))) {
        const create = text.match(QUALIFIED_CREATE_TABLE);
        const name = create && !create[1] && qualifiedIdentifier(create[2]).at(-1).toLowerCase();
        if (name && !known.has(name) && !(bornHere.get(name) <= h.path)) bornHere.set(name, h.path);
      }
    }
  }
  const newMigrationPaths = new Set(newInHead.filter(h => !renamePairings.has(h.path)).map(h => h.path));
  const holdsNoDataYet = (ev, path) => {
    if (ev.type !== "sql.drop_table" && ev.type !== "sql.drop_column") return false;
    const born = bornHere.get(ev.entityId.replace(/^db\.(?:table|column):/, "").split(".")[0].toLowerCase());
    return born !== undefined && born < path && getDir(born) === getDir(path);
  };
  for (const [path, headSrc] of headMap.entries()) {
    const baseSrc = baseMap.get(path) || renamePairings.get(path);
    if (baseSrc && normalizeMigrationContent(baseSrc.content) === normalizeMigrationContent(headSrc.content)) continue;
    const fname = path.split("/").pop();
    const isRepeatable = /^r__.*\.sql$/i.test(fname);
    const already = new Set((isRepeatable ? [] : baseSrc?.events || []).map(ev => `${ev.type}\u0000${ev.entityId}`));
    for (const ev of headSrc.events || []) {
      if (already.has(`${ev.type}\u0000${ev.entityId}`)) continue;
      const { tableCreationFile, addedColumnFiles, ...event } = ev;
      const newTable = !isTruncated && newMigrationPaths.has(tableCreationFile);
      if (ev.type === "sql.update_without_where") {
        const backfill = addedColumnFiles?.every(file => newMigrationPaths.has(file));
        if (!newMigrationPaths.has(path) || newTable || backfill) continue;
      }
      if (!baseSrc && ev.type === "sql.constraint_on_existing_rows" && newTable) continue;
      if (!baseSrc && !isRepeatable && holdsNoDataYet(ev, path)) continue;
      events.push(event);
    }
  }

  // 3. Reused db.* events for db.column entities (if not truncated)
  if (!isTruncated) {
    const baseEntities = new Map((base.entities || []).map(e => [e.id, e]));
    const headEntities = new Map((head.entities || []).map(e => [e.id, e]));
    const renamedColumnBefore = new Set(
      events
        .filter(e => e.type === "sql.rename" && e.kind === "db.column" && typeof e.before === "string")
        .map(e => e.before.toLowerCase())
    );

    // Check removed db.column entities
    for (const [id, baseEnt] of baseEntities.entries()) {
      if (baseEnt.kind === "db.column" && !headEntities.has(id)) {
        const baseColumnKey = `${baseEnt.attrs?.table}.${baseEnt.attrs?.name}`.toLowerCase();
        if (renamedColumnBefore.has(baseColumnKey)) {
          const genericIdx = events.findIndex(e => e.type === "entity.removed" && e.entityId === id);
          if (genericIdx !== -1) events.splice(genericIdx, 1);
          continue;
        }
        const tableId = `db.table:${baseEnt.attrs?.table}`;
        // If table was also removed, entity.removed(db.table) was already emitted; suppress column removed
        if (headEntities.has(tableId)) {
          // Replace any entity.removed for this column with db.field_removed
          const existingRemovedIdx = events.findIndex(
            e => e.type === "entity.removed" && e.entityId === id
          );
          const colRemovedEv = {
            type: "db.field_removed",
            entityId: id,
            kind: "db.column",
            before: `${baseEnt.attrs?.table}.${baseEnt.attrs?.name}`,
            source: baseEnt.source,
            message: `Database column '${baseEnt.attrs?.table}.${baseEnt.attrs?.name}' was removed`
          };
          if (existingRemovedIdx !== -1) {
            events[existingRemovedIdx] = colRemovedEv;
          } else {
            events.push(colRemovedEv);
          }
        } else {
          // Clean up any generic entity.removed for columns of dropped tables
          const genericIdx = events.findIndex(
            e => e.type === "entity.removed" && e.entityId === id
          );
          if (genericIdx !== -1) events.splice(genericIdx, 1);
        }
      }
    }

    // Check modified db.column entities
    for (const [id, headEnt] of headEntities.entries()) {
      if (headEnt.kind === "db.column" && baseEntities.has(id)) {
        const baseEnt = baseEntities.get(id);
        const bAttrs = baseEnt.attrs || {};
        const hAttrs = headEnt.attrs || {};
        const source = headEnt.source || baseEnt.source;

        // db.field_type_changed
        if (bAttrs.type !== hAttrs.type) {
          events.push({
            type: "db.field_type_changed",
            entityId: id,
            kind: "db.column",
            before: bAttrs.type,
            after: hAttrs.type,
            source,
            message: `Column '${hAttrs.table}.${hAttrs.name}' type changed from '${bAttrs.type}' to '${hAttrs.type}'`
          });
        }

        // db.field_made_required (optional -> required)
        if (!bAttrs.notNull && hAttrs.notNull) {
          events.push({
            type: "db.field_made_required",
            entityId: id,
            kind: "db.column",
            before: "optional",
            after: "required",
            source,
            message: `Column '${hAttrs.table}.${hAttrs.name}' was made required`
          });
        }

        // db.field_unique_added
        if (!bAttrs.unique && hAttrs.unique) {
          events.push({
            type: "db.field_unique_added",
            entityId: id,
            kind: "db.column",
            before: false,
            after: true,
            source,
            message: `Column '${hAttrs.table}.${hAttrs.name}' was made unique`
          });
        }
      }
    }
  }
}

/**
 * Recommended guardrail rules for SQL migrations.
 */
export const SQL_RECOMMENDED_RULES = [
  {
    id: "sql-no-drop-schema",
    on: "sql.drop_schema",
    level: "hard",
    adjustable: false,
    owners: [],
    message: "Dropping a database schema is destructive and breaks running services.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-drop-database",
    on: "sql.drop_database",
    level: "hard",
    adjustable: false,
    owners: [],
    message: "Dropping a database is destructive and causes permanent data loss.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-truncate",
    on: "sql.truncate",
    level: "soft",
    adjustable: true,
    owners: [],
    message: "Truncating a database table is destructive and deletes all rows.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-delete-all",
    on: "sql.delete_all",
    level: "soft",
    adjustable: true,
    owners: [],
    message: "Deleting all rows from a table without a WHERE clause is destructive.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-drop-table",
    on: "sql.drop_table",
    level: "soft",
    adjustable: true,
    owners: [],
    message: "Dropping a database table is destructive and breaks running services.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-drop-column",
    on: "sql.drop_column",
    level: "soft",
    adjustable: true,
    owners: [],
    message: "Dropping a database column is destructive and breaks running queries.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-type-narrowed",
    on: "sql.type_narrowed",
    level: "warn",
    adjustable: true,
    owners: [],
    message: "Narrowing a column type risks data truncation or migration failures.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-not-null-without-default",
    on: "sql.not_null_without_default",
    level: "warn",
    adjustable: true,
    owners: [],
    message: "Adding or setting a NOT NULL column without a DEFAULT will fail on non-empty tables.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-constraint-on-existing-rows",
    on: "sql.constraint_on_existing_rows",
    level: "warn",
    adjustable: true,
    owners: [],
    message: "Existing rows may violate a new constraint.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-index-without-concurrently",
    on: "sql.index_without_concurrently",
    level: "warn",
    adjustable: true,
    owners: [],
    message: "Creating an index on an existing table without CONCURRENTLY locks the table against writes.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-rename",
    on: "sql.rename",
    level: "warn",
    adjustable: true,
    owners: [],
    message: "Renaming a database table or column breaks running queries during zero-downtime deploys.",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-migrations-moved",
    on: "sql.migrations_moved",
    level: "soft",
    adjustable: true,
    owners: [],
    message: "Applied migration files were moved with identical content (folder move).",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  },
  {
    id: "sql-no-migration-edited",
    on: "sql.migration_edited",
    level: "hard",
    adjustable: false,
    owners: [],
    message: "Previously applied migration was edited in head (migration history rewrite).",
    docs: "https://github.com/Zune2004/archtour/blob/main/docs/GUARDRAILS.md#3-built-in-pack-archtourrecommended"
  }
];
