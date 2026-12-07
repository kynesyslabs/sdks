#!/usr/bin/env node
/**
 * CI hygiene checker.
 *
 * Workflows (.github/workflows/*.yml and *.yaml):
 * - `uses:` must be a 40-hex commit SHA or a local `./` path
 * - every job needs its own `timeout-minutes`
 * - `npm ci`, `npm publish`, and `bun install` need `--ignore-scripts`
 *
 * Tests (src/tests source files):
 * - flag focused-test markers `.only(`, `fit(`, and `fdescribe(` in code
 *
 * Check functions are pure. The CLI prints a human summary, or JSON with
 * `--json`, and exits 1 when it finds anything.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {Object} Finding
 * @property {string} rule
 * @property {string} file
 * @property {number} line
 * @property {string} message
 * @property {string} [job]
 * @property {string} [command]
 */

/**
 * @typedef {Object} Report
 * @property {boolean} ok
 * @property {Finding[]} findings
 */

const SHA40 = /^[0-9a-fA-F]{40}$/;
const KEY_RE = /^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/;
const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const PACKAGE_SUBCOMMANDS = {
  npm: new Set(["ci", "publish"]),
  bun: new Set(["install"]),
};
const VALUE_FLAGS = new Set([
  "--prefix", "-C", "--userconfig", "--globalconfig", "--cache", "--registry",
  "--scope", "--script-shell", "--omit", "--workspace", "-w", "--include",
  "--install-strategy", "--cpu", "--os", "--tag", "--message", "-m", "--otp",
  "--pack-destination", "--cache-folder", "--filter", "--cwd", "--config",
  "--backend", "-c", "-F",
]);
const NPX_VALUE_FLAGS = new Set([
  "--package", "-p", "--call", "-c", "--npm", "--node-arg", "--node-options",
]);
const WRAPPERS = new Set(["sudo", "command", "exec", "time", "nohup", "nice"]);
const WRAPPER_VALUE_FLAGS = new Set(["-u", "--user", "-g", "--group"]);

/**
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
function dedupe(findings) {
  const seen = new Set();
  const out = [];
  for (const finding of findings) {
    const key = [
      finding.rule,
      finding.file,
      finding.line,
      finding.job ?? "",
      finding.command ?? "",
      finding.message,
    ].join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
}

/**
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
function sortFindings(findings) {
  return dedupe(findings).sort((a, b) =>
    a.file.localeCompare(b.file)
    || a.line - b.line
    || a.rule.localeCompare(b.rule)
    || a.message.localeCompare(b.message));
}

/**
 * @param {string} value
 */
function displayRef(value) {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > 180 ? `${oneLine.slice(0, 177)}...` : oneLine;
}

/**
 * @param {string} file
 * @returns {Finding}
 */
function parseFinding(file) {
  return {
    rule: "workflow-parse",
    file,
    line: 1,
    message: "workflow YAML could not be parsed",
  };
}

/**
 * @param {string} line
 */
function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'" && line[i + 1] === "'") {
        i++;
        continue;
      }
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/**
 * @param {string} code
 */
function splitIndent(code) {
  let indent = 0;
  let i = 0;
  while (i < code.length) {
    if (code[i] === " ") indent += 1;
    else if (code[i] === "\t") indent += 2;
    else break;
    i++;
  }
  return { indent, text: code.slice(i) };
}

/**
 * @param {string} source
 */
function preprocess(source) {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return text.split("\n").map((raw, index) => {
    const code = stripYamlComment(raw).replace(/[ \t]+$/, "");
    const { indent, text: body } = splitIndent(code);
    return {
      number: index + 1,
      indent,
      text: body,
      blank: body.trim() === "",
    };
  });
}

/**
 * @param {string} value
 */
function unescapeDouble(value) {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "\\") {
      out += value[i];
      continue;
    }
    const next = value[++i];
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next === undefined) out += "\\";
    else out += next;
  }
  return out;
}

/**
 * @param {string} value
 */
function unquote(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return unescapeDouble(value.slice(1, -1));
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/**
 * @param {string} value
 */
function isBlockHeader(value) {
  return /^[|>][+-]?\d*$|^[|>]\d*[+-]?$/.test(value);
}

/**
 * @param {string} text
 */
function bracketsBalanced(text) {
  let square = 0;
  let curly = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'" && text[i + 1] === "'") {
        i++;
        continue;
      }
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "[") square++;
    else if (c === "]") square--;
    else if (c === "{") curly++;
    else if (c === "}") curly--;
  }
  return square <= 0 && curly <= 0;
}

/**
 * @param {string} text
 * @returns {{ key: string, valueText: string } | null}
 */
function splitKey(text) {
  if (text.startsWith("'") || text.startsWith('"')) {
    const quote = text[0];
    let i = 1;
    while (i < text.length) {
      if (quote === '"' && text[i] === "\\") {
        i += 2;
        continue;
      }
      if (quote === "'" && text[i] === "'" && text[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (text[i] === quote) {
        const rawKey = text.slice(1, i);
        const after = text.slice(i + 1).trim();
        if (!after.startsWith(":")) return null;
        const key = quote === "'" ? rawKey.replace(/''/g, "'") : unescapeDouble(rawKey);
        return { key, valueText: after.slice(1).trim() };
      }
      i++;
    }
    return null;
  }
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'" && text[i + 1] === "'") {
        i++;
        continue;
      }
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === ":") {
      const key = text.slice(0, i).trim();
      if (!KEY_RE.test(key)) return null;
      return { key, valueText: text.slice(i + 1).trim() };
    }
  }
  return null;
}

/**
 * @param {string} value
 * @param {number} line
 */
function scalarNode(value, line) {
  return {
    kind: "scalar",
    value,
    line,
    lineOf: () => line,
  };
}

/**
 * @param {{ key: string, keyLine: number, value: any }[]} entries
 * @param {number} line
 */
function mapNode(entries, line) {
  return { kind: "map", entries, line };
}

/**
 * @param {{ value: any, line: number }[]} items
 * @param {number} line
 */
function seqNode(items, line) {
  return { kind: "seq", items, line };
}

/**
 * @param {{ blank: boolean, text: string, line: number }[]} parts
 * @param {boolean} fold
 * @param {number} keyLine
 */
function buildBlockScalar(parts, fold, keyLine) {
  /** @type {number[]} */
  const lineByChar = [];
  let value = "";
  const push = (text, line) => {
    for (let i = 0; i < text.length; i++) lineByChar.push(line);
    value += text;
  };
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (index > 0) {
      const previous = parts[index - 1];
      if (!fold || part.blank || previous.blank) push("\n", part.line);
      else push(" ", previous.line);
    }
    if (!part.blank) push(part.text, part.line);
  }
  const fallback = parts[0]?.line ?? keyLine;
  return {
    kind: "scalar",
    value,
    line: fallback,
    lineOf: (index) => lineByChar[index] ?? fallback,
  };
}

/**
 * @param {string} source
 */
function parseYaml(source) {
  const lines = preprocess(source);
  let i = 0;
  const skip = () => {
    while (i < lines.length && lines[i].blank) i++;
  };

  /**
   * @param {number} keyIndent
   * @param {string} header
   * @param {number} keyLine
   */
  function parseBlock(keyIndent, header, keyLine) {
    const fold = header.startsWith(">");
    /** @type {{ blank: boolean, text: string, line: number }[]} */
    const parts = [];
    while (i < lines.length) {
      const line = lines[i];
      if (!line.blank && line.indent <= keyIndent) break;
      parts.push({
        blank: line.blank,
        text: line.blank ? "" : line.text,
        line: line.number,
      });
      i++;
    }
    return buildBlockScalar(parts, fold, keyLine);
  }

  /**
   * @param {string} firstText
   * @param {number} keyLine
   */
  function parseFlow(firstText, keyLine) {
    let text = firstText;
    while (!bracketsBalanced(text) && i < lines.length) {
      text += ` ${lines[i].text}`;
      i++;
    }
    return scalarNode(text.trim(), keyLine);
  }

  /**
   * @param {number} keyIndent
   * @param {string} valueText
   * @param {number} keyLine
   */
  function parseValue(keyIndent, valueText, keyLine) {
    if (isBlockHeader(valueText)) return parseBlock(keyIndent, valueText, keyLine);
    if (valueText === "") {
      skip();
      if (i >= lines.length) return scalarNode("", keyLine);
      const next = lines[i];
      const dashed = next.text.startsWith("- ") || next.text === "-";
      if (next.indent > keyIndent) return dashed ? parseSeq(next.indent) : parseMap(next.indent);
      if (next.indent === keyIndent && dashed) return parseSeq(next.indent);
      return scalarNode("", keyLine);
    }
    if (valueText.startsWith("[") || valueText.startsWith("{")) return parseFlow(valueText, keyLine);
    return scalarNode(unquote(valueText), keyLine);
  }

  /**
   * @param {number} indent
   */
  function parseMap(indent) {
    /** @type {{ key: string, keyLine: number, value: any }[]} */
    const entries = [];
    const start = i < lines.length ? lines[i].number : 1;
    while (i < lines.length) {
      skip();
      if (i >= lines.length) break;
      const line = lines[i];
      if (line.indent < indent || line.indent > indent) break;
      if (line.text.startsWith("- ") || line.text === "-") break;
      const split = splitKey(line.text);
      if (!split) {
        i++;
        continue;
      }
      const keyLine = line.number;
      i++;
      const value = parseValue(indent, split.valueText, keyLine);
      entries.push({ key: split.key, keyLine, value });
    }
    return mapNode(entries, start);
  }

  /**
   * @param {number} indent
   */
  function parseSeq(indent) {
    /** @type {{ value: any, line: number }[]} */
    const items = [];
    const start = i < lines.length ? lines[i].number : 1;
    while (i < lines.length) {
      skip();
      if (i >= lines.length) break;
      const line = lines[i];
      if (line.indent < indent || line.indent > indent) break;
      if (!(line.text.startsWith("- ") || line.text === "-")) break;
      const rest = line.text === "-" ? "" : line.text.slice(2);
      const itemLine = line.number;
      const dashIndent = line.indent;
      i++;
      if (rest === "") {
        skip();
        if (i < lines.length && lines[i].indent > dashIndent) {
          const dashed = lines[i].text.startsWith("- ") || lines[i].text === "-";
          const nested = dashed ? parseSeq(lines[i].indent) : parseMap(lines[i].indent);
          items.push({ value: nested, line: itemLine });
        } else {
          items.push({ value: scalarNode("", itemLine), line: itemLine });
        }
        continue;
      }
      const split = splitKey(rest);
      if (split) {
        const keyIndent = dashIndent + 2;
        const value = parseValue(keyIndent, split.valueText, itemLine);
        const entries = [{ key: split.key, keyLine: itemLine, value }];
        const restMap = parseMap(keyIndent);
        entries.push(...restMap.entries);
        items.push({ value: mapNode(entries, itemLine), line: itemLine });
        continue;
      }
      if (rest.startsWith("[") || rest.startsWith("{")) {
        items.push({ value: parseFlow(rest, itemLine), line: itemLine });
        continue;
      }
      items.push({ value: scalarNode(unquote(rest), itemLine), line: itemLine });
    }
    return seqNode(items, start);
  }

  skip();
  if (i < lines.length && (lines[i].text === "---" || lines[i].text === "...")) {
    i++;
    skip();
  }
  if (i >= lines.length) return mapNode([], 1);
  if (lines[i].text.startsWith("- ") || lines[i].text === "-") return parseSeq(lines[i].indent);
  return parseMap(lines[i].indent);
}

/**
 * @param {any} node
 * @param {string} key
 */
function entryByKey(node, key) {
  if (!node || node.kind !== "map") return undefined;
  return node.entries.find((entry) => entry.key === key);
}

/**
 * @param {any} entry
 */
function timeoutPresent(entry) {
  return Boolean(entry && entry.value?.kind === "scalar" && entry.value.value.trim() !== "");
}

/**
 * @param {string} raw
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
function classifyUses(raw) {
  const value = raw.trim();
  if (value.startsWith("./")) return { ok: true };
  const at = value.lastIndexOf("@");
  const ref = at === -1 ? "" : value.slice(at + 1).trim();
  if (SHA40.test(ref)) return { ok: true };
  const shown = displayRef(value || "(empty)");
  if (at === -1) return { ok: false, message: `action ref "${shown}" has no commit SHA` };
  return { ok: false, message: `action ref "${shown}" is not pinned to a 40-character commit SHA` };
}

/**
 * @param {any} uses
 * @param {string} file
 * @param {Finding[]} findings
 */
function checkUses(uses, file, findings) {
  if (!uses) return;
  if (uses.value?.kind !== "scalar") {
    findings.push({
      rule: "unpinned-action",
      file,
      line: uses.keyLine,
      message: "action ref is not pinned to a 40-character commit SHA",
    });
    return;
  }
  const result = classifyUses(uses.value.value);
  if (result.ok) return;
  findings.push({
    rule: "unpinned-action",
    file,
    line: uses.keyLine,
    message: result.message,
  });
}

/**
 * @param {string} text
 */
function baseBin(text) {
  const slash = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
  const name = slash === -1 ? text : text.slice(slash + 1);
  return name.replace(/\.(exe|cmd)$/i, "");
}

/**
 * @param {{ text: string }[]} argv
 */
function hasIgnoreScripts(argv) {
  return argv.some((token) => {
    if (token.text === "--ignore-scripts") return true;
    if (!token.text.startsWith("--ignore-scripts=")) return false;
    const value = token.text.slice("--ignore-scripts=".length).toLowerCase();
    return value === "true" || value === "1";
  });
}

/**
 * @param {{ text: string }[]} argv
 * @param {Set<string>} valueFlags
 */
function firstSubcommand(argv, valueFlags) {
  for (let i = 1; i < argv.length; i++) {
    const text = argv[i].text;
    if (text === "--") return argv[i + 1] ?? null;
    if (text.startsWith("-")) {
      const name = text.includes("=") ? text.slice(0, text.indexOf("=")) : text;
      if (!text.includes("=") && valueFlags.has(name)) i++;
      continue;
    }
    return argv[i];
  }
  return null;
}

/**
 * @param {{ text: string, quoted?: boolean, line: number }[]} tokens
 * @param {{ line: number, command: string }[]} findings
 * @param {boolean} allowLaunchers
 */
function notePackageManager(tokens, findings, allowLaunchers) {
  let i = 0;
  while (i < tokens.length && !tokens[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].text)) {
    if (tokens[i].text.endsWith("=") && tokens[i + 1]?.quoted) i++;
    i++;
  }
  while (i < tokens.length && WRAPPERS.has(baseBin(tokens[i].text))) {
    i++;
    while (i < tokens.length && tokens[i].text.startsWith("-")) {
      const name = tokens[i].text.includes("=")
        ? tokens[i].text.slice(0, tokens[i].text.indexOf("="))
        : tokens[i].text;
      if (!tokens[i].text.includes("=") && WRAPPER_VALUE_FLAGS.has(name)) i++;
      i++;
    }
  }
  if (i >= tokens.length) return;
  const bin = baseBin(tokens[i].text);
  if (allowLaunchers && (bin === "npx" || bin === "bunx")) {
    const launcherArgs = tokens.slice(i);
    for (let cursor = 1; cursor < launcherArgs.length; cursor++) {
      const text = launcherArgs[cursor].text;
      if (text === "--") {
        notePackageManager(launcherArgs.slice(cursor + 1), findings, false);
        return;
      }
      if (text.startsWith("-")) {
        const name = text.includes("=") ? text.slice(0, text.indexOf("=")) : text;
        if (!text.includes("=") && NPX_VALUE_FLAGS.has(name)) cursor++;
        continue;
      }
      notePackageManager(launcherArgs.slice(cursor), findings, false);
      return;
    }
    return;
  }
  const watched = PACKAGE_SUBCOMMANDS[bin];
  if (!watched) return;
  const argv = tokens.slice(i);
  const sub = firstSubcommand(argv, VALUE_FLAGS);
  if (!sub || !watched.has(sub.text)) return;
  if (hasIgnoreScripts(argv)) return;
  findings.push({ line: tokens[i].line, command: `${bin} ${sub.text}` });
}

/**
 * @param {string} script
 * @param {number} open
 */
function matchingParen(script, open) {
  let depth = 1;
  let quote = null;
  for (let i = open + 2; i < script.length; i++) {
    const c = script[i];
    const n = script[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"' || quote === "`") {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "\\" && n === "\n") {
      i++;
      continue;
    }
    if (c === "$" && n === "(") {
      depth++;
      i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return script.length - 1;
}

/**
 * @param {string} script
 * @param {number} open
 */
function matchingBacktick(script, open) {
  for (let i = open + 1; i < script.length; i++) {
    if (script[i] === "\\") {
      i++;
      continue;
    }
    if (script[i] === "`") return i;
  }
  return script.length;
}

/**
 * @param {string} script
 * @param {number} start
 * @param {number} end
 * @param {(index: number) => number} lineOf
 * @param {{ line: number, command: string }[]} findings
 * @param {number} depth
 */
function scanExpansions(script, start, end, lineOf, findings, depth) {
  let quote = null;
  for (let i = start; i < end; i++) {
    const c = script[i];
    const n = script[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"' || quote === "`") {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && c === "$" && n === "(") {
        const close = matchingParen(script, i);
        walkShell(script, i + 2, close, lineOf, findings, depth + 1);
        i = close;
        continue;
      }
      if (quote === '"' && c === "`") {
        const close = matchingBacktick(script, i);
        walkShell(script, i + 1, close, lineOf, findings, depth + 1);
        i = close;
        continue;
      }
      continue;
    }
    if (c === "'") {
      quote = "'";
      continue;
    }
    if (c === '"') {
      quote = '"';
      continue;
    }
    if (c === "`") {
      quote = "`";
      const close = matchingBacktick(script, i);
      walkShell(script, i + 1, close, lineOf, findings, depth + 1);
      i = close;
      quote = null;
      continue;
    }
    if (c === "$" && n === "(") {
      const close = matchingParen(script, i);
      walkShell(script, i + 2, close, lineOf, findings, depth + 1);
      i = close;
    }
  }
}

/**
 * @param {string} script
 * @param {number} i
 * @param {number} end
 * @returns {{ headerEnd: number, delim: string, quoted: boolean } | null}
 */
function readHeredocHeader(script, i, end) {
  let j = i + 2;
  if (script[j] === "-") j++;
  let quoted = false;
  let delim = "";
  if (script[j] === "'" || script[j] === '"') {
    const quote = script[j];
    quoted = true;
    j++;
    const start = j;
    while (j < end && script[j] !== quote) j++;
    delim = script.slice(start, j);
    if (script[j] === quote) j++;
  } else {
    const start = j;
    while (j < end && /[A-Za-z0-9_-]/.test(script[j])) j++;
    delim = script.slice(start, j);
  }
  if (!delim) return null;
  return { headerEnd: j, delim, quoted };
}

/**
 * @param {string} script
 * @param {number} start
 * @param {number} end
 * @param {(index: number) => number} lineOf
 * @param {{ line: number, command: string }[]} findings
 * @param {number} depth
 */
function walkShell(script, start, end, lineOf, findings, depth) {
  if (depth > 12 || start >= end) return;
  /** @type {{ text: string, quoted: boolean, line: number }[]} */
  let tokens = [];
  /** @type {{ delim: string, quoted: boolean }[]} */
  const pending = [];
  let i = start;

  const flush = () => {
    if (tokens.length) notePackageManager(tokens, findings, true);
    tokens = [];
  };
  const lineOfSafe = (index) => {
    const line = lineOf(Math.max(0, Math.min(index, script.length - 1)));
    return Number.isInteger(line) && line > 0 ? line : 1;
  };

  const consumeHeredocs = () => {
    while (pending.length) {
      const heredoc = pending.shift();
      const bodyStart = i;
      let bodyEnd = i;
      while (i < end) {
        let lineEnd = i;
        while (lineEnd < end && script[lineEnd] !== "\n" && script[lineEnd] !== "\r") lineEnd++;
        const line = script.slice(i, lineEnd).replace(/^\t+/, "").trim();
        let next = lineEnd;
        if (script[lineEnd] === "\r") next = script[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1;
        else if (lineEnd < end) next = lineEnd + 1;
        if (line === heredoc.delim) {
          bodyEnd = i;
          i = next;
          break;
        }
        bodyEnd = next;
        i = next;
        if (lineEnd >= end) break;
      }
      if (!heredoc.quoted) scanExpansions(script, bodyStart, bodyEnd, lineOf, findings, depth);
    }
  };

  while (i < end) {
    const before = i;
    const c = script[i];
    const n = script[i + 1];
    if (c === "\\" && (n === "\n" || n === "\r")) {
      i += n === "\r" && script[i + 2] === "\n" ? 3 : 2;
      if (i === before) i++;
      continue;
    }
    if (c === "\n" || c === "\r") {
      flush();
      if (c === "\r" && n === "\n") i += 2;
      else i++;
      consumeHeredocs();
      continue;
    }
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "#") {
      while (i < end && script[i] !== "\n" && script[i] !== "\r") i++;
      continue;
    }
    if (c === "&" || c === "|" || c === ";") {
      flush();
      if ((c === "&" && n === "&") || (c === "|" && (n === "|" || n === "&"))) i += 2;
      else i++;
      continue;
    }
    if (c === "(" || c === ")" || c === "{" || c === "}") {
      flush();
      i++;
      continue;
    }
    if (c === "<" && n === "<") {
      const header = readHeredocHeader(script, i, end);
      if (header) {
        pending.push(header);
        i = header.headerEnd;
        continue;
      }
    }
    if (c === "'") {
      const line = lineOfSafe(i);
      let text = "";
      i++;
      while (i < end && script[i] !== "'") text += script[i++];
      if (script[i] === "'") i++;
      tokens.push({ text, quoted: true, line });
      continue;
    }
    if (c === '"') {
      const line = lineOfSafe(i);
      let text = "";
      i++;
      while (i < end) {
        const current = script[i];
        const next = script[i + 1];
        if (current === "\\") {
          if (next === undefined) {
            i++;
            break;
          }
          if (next !== "\n" && next !== "\r") text += next;
          i += next === "\r" && script[i + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (current === '"') {
          i++;
          break;
        }
        if (current === "$" && next === "(") {
          const close = matchingParen(script, i);
          walkShell(script, i + 2, close, lineOf, findings, depth + 1);
          i = close + 1;
          continue;
        }
        if (current === "`") {
          const close = matchingBacktick(script, i);
          walkShell(script, i + 1, close, lineOf, findings, depth + 1);
          i = close + 1;
          continue;
        }
        text += current;
        i++;
      }
      tokens.push({ text, quoted: true, line });
      continue;
    }
    if (c === "`") {
      const close = matchingBacktick(script, i);
      walkShell(script, i + 1, close, lineOf, findings, depth + 1);
      i = close + 1;
      continue;
    }
    if (c === "$" && n === "(") {
      const close = matchingParen(script, i);
      walkShell(script, i + 2, close, lineOf, findings, depth + 1);
      i = close + 1;
      continue;
    }
    const line = lineOfSafe(i);
    let text = "";
    while (i < end) {
      const current = script[i];
      const next = script[i + 1];
      if (current === "\\" && next !== undefined && next !== "\n" && next !== "\r") {
        text += next;
        i += 2;
        continue;
      }
      if (current === "\\" && (next === "\n" || next === "\r")) break;
      if (current === " " || current === "\t" || current === "\n" || current === "\r") break;
      if (current === "'" || current === '"' || current === "`") break;
      if (current === ";" || current === "|" || current === "&") break;
      if (current === "(" || current === ")" || current === "{" || current === "}") break;
      if (current === "<" && next === "<") break;
      if (current === "$" && next === "(") break;
      if (current === "$" && next === "{") {
        text += "${";
        i += 2;
        let braces = 1;
        while (i < end && braces > 0) {
          if (script[i] === "{") braces++;
          else if (script[i] === "}") braces--;
          text += script[i];
          i++;
        }
        continue;
      }
      text += current;
      i++;
    }
    if (text) tokens.push({ text, quoted: false, line });
    if (i === before) i++;
  }
  flush();
}

/**
 * @param {string} script
 * @param {(index: number) => number} lineOf
 */
function scanShell(script, lineOf) {
  /** @type {{ line: number, command: string }[]} */
  const hits = [];
  walkShell(script, 0, script.length, lineOf, hits, 0);
  return hits;
}

/**
 * @param {any} run
 * @param {string} file
 * @param {Finding[]} findings
 */
function checkRun(run, file, findings) {
  if (!run || run.value?.kind !== "scalar") return;
  const hits = scanShell(run.value.value, run.value.lineOf);
  for (const hit of hits) {
    findings.push({
      rule: "lifecycle-scripts",
      file,
      line: hit.line,
      command: hit.command,
      message: `${hit.command} runs without --ignore-scripts`,
    });
  }
}

/**
 * @param {any} step
 * @param {string} file
 * @param {Finding[]} findings
 */
function inspectStep(step, file, findings) {
  if (!step || step.kind !== "map") return;
  checkUses(entryByKey(step, "uses"), file, findings);
  checkRun(entryByKey(step, "run"), file, findings);
}

/**
 * @param {any} job
 * @param {string} file
 * @param {Finding[]} findings
 */
function inspectJob(job, file, findings) {
  if (!job.value || job.value.kind !== "map") {
    findings.push({
      rule: "job-timeout",
      file,
      line: job.keyLine,
      job: job.key,
      message: `job "${job.key}" has no timeout-minutes`,
    });
    return;
  }
  if (!timeoutPresent(entryByKey(job.value, "timeout-minutes"))) {
    findings.push({
      rule: "job-timeout",
      file,
      line: job.keyLine,
      job: job.key,
      message: `job "${job.key}" has no timeout-minutes`,
    });
  }
  checkUses(entryByKey(job.value, "uses"), file, findings);
  const steps = entryByKey(job.value, "steps");
  if (steps?.value?.kind === "seq") {
    for (const item of steps.value.items) inspectStep(item.value, file, findings);
  }
}

/**
 * @param {any} doc
 * @param {string} file
 * @returns {Finding[]}
 */
function auditDoc(doc, file) {
  if (!doc || doc.kind !== "map") return [parseFinding(file)];
  const jobs = entryByKey(doc, "jobs");
  if (!jobs) return [];
  if (jobs.value?.kind === "scalar") {
    const text = jobs.value.value.trim();
    if (text === "{}" || text === "") return [];
    if (text.startsWith("{")) {
      return [{
        rule: "workflow-parse",
        file,
        line: jobs.keyLine,
        message: "jobs uses flow syntax this checker does not read",
      }];
    }
  }
  if (jobs.value?.kind !== "map") {
    return [{
      rule: "job-timeout",
      file,
      line: jobs.keyLine,
      message: "jobs is not a block mapping, so job timeouts cannot be checked",
    }];
  }
  /** @type {Finding[]} */
  const findings = [];
  for (const job of jobs.value.entries) inspectJob(job, file, findings);
  return sortFindings(findings);
}

/**
 * @param {string} source
 * @param {string} [file]
 * @returns {Finding[]}
 */
export function checkWorkflowYaml(source, file = "<workflow>") {
  if (typeof source !== "string" || source.includes("\0")) return [parseFinding(file)];
  try {
    return auditDoc(parseYaml(source), file);
  } catch {
    return [parseFinding(file)];
  }
}

/**
 * @param {string} source
 * @param {number} index
 */
function lineNumberAt(source, index) {
  let line = 1;
  const stop = Math.min(Math.max(index, 0), source.length);
  for (let i = 0; i < stop; i++) if (source[i] === "\n") line++;
  return line;
}

/**
 * @param {string} codeTail
 */
function canStartRegex(codeTail) {
  const trimmed = codeTail.trimEnd();
  if (!trimmed) return true;
  const prev = trimmed[trimmed.length - 1];
  if ("([{,;!&|?:=~+-*%^".includes(prev)) return true;
  return /(?:^|[^A-Za-z0-9_$])(return|case|throw|typeof|delete|void|await|yield)$/.test(trimmed);
}

/**
 * @param {string} source
 * @param {number} start
 * @returns {number | null}
 */
function readRegexEnd(source, start) {
  let cls = false;
  for (let i = start + 1; i < source.length; i++) {
    const c = source[i];
    if (c === "\n") return null;
    if (c === "\\") {
      i++;
      continue;
    }
    if (cls) {
      if (c === "]") cls = false;
      continue;
    }
    if (c === "[") {
      cls = true;
      continue;
    }
    if (c === "/") {
      let end = i + 1;
      while (end < source.length && /[a-z]/i.test(source[end])) end++;
      return end;
    }
  }
  return null;
}

/**
 * Preserve indexes and newlines. Comments, strings, and regex literals become spaces.
 * @param {string} source
 */
function maskNonCode(source) {
  let out = "";
  let codeTail = "";
  /** @type {{ type: string, depth?: number }[]} */
  const modes = [{ type: "code" }];
  const pushCode = (text) => {
    out += text;
    codeTail = (codeTail + text).slice(-48);
  };
  const pushMasked = (text) => {
    for (const ch of text) out += ch === "\n" ? "\n" : " ";
  };
  const closeString = (quote) => {
    modes.pop();
    pushMasked(quote);
    codeTail = `${codeTail}"`.slice(-48);
  };

  for (let i = 0; i < source.length;) {
    const mode = modes[modes.length - 1];
    const c = source[i];
    const n = source[i + 1];
    if (mode.type === "line") {
      if (c === "\n") {
        modes.pop();
        pushCode("\n");
      } else pushMasked(c);
      i++;
      continue;
    }
    if (mode.type === "block") {
      if (c === "*" && n === "/") {
        modes.pop();
        pushMasked("*/");
        codeTail = `${codeTail};`.slice(-48);
        i += 2;
        continue;
      }
      pushMasked(c);
      i++;
      continue;
    }
    if (mode.type === "sq" || mode.type === "dq" || mode.type === "tpl") {
      if (c === "\\" && mode.type !== "sq") {
        pushMasked(source.slice(i, Math.min(i + 2, source.length)));
        i += n === undefined ? 1 : 2;
        continue;
      }
      if ((mode.type === "sq" && c === "'") || (mode.type === "dq" && c === '"') || (mode.type === "tpl" && c === "`")) {
        closeString(c);
        i++;
        continue;
      }
      if (mode.type === "tpl" && c === "$" && n === "{") {
        pushMasked("${");
        modes.push({ type: "subst", depth: 0 });
        i += 2;
        continue;
      }
      pushMasked(c);
      i++;
      continue;
    }
    if (mode.type === "subst") {
      if (c === "{") mode.depth = (mode.depth ?? 0) + 1;
      else if (c === "}") {
        if ((mode.depth ?? 0) === 0) {
          modes.pop();
          pushMasked("}");
          i++;
          continue;
        }
        mode.depth = (mode.depth ?? 1) - 1;
      }
    }
    if (c === "/" && n === "/") {
      modes.push({ type: "line" });
      pushMasked("//");
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      modes.push({ type: "block" });
      pushMasked("/*");
      i += 2;
      continue;
    }
    if (c === "'") {
      modes.push({ type: "sq" });
      pushMasked("'");
      i++;
      continue;
    }
    if (c === '"') {
      modes.push({ type: "dq" });
      pushMasked('"');
      i++;
      continue;
    }
    if (c === "`") {
      modes.push({ type: "tpl" });
      pushMasked("`");
      i++;
      continue;
    }
    if (c === "/" && canStartRegex(codeTail)) {
      const end = readRegexEnd(source, i);
      if (end !== null) {
        pushMasked(source.slice(i, end));
        codeTail = `${codeTail}"`.slice(-48);
        i = end;
        continue;
      }
    }
    pushCode(c);
    i++;
  }
  return out;
}

/**
 * @param {string} source
 * @param {string} [file]
 * @returns {Finding[]}
 */
export function checkTestSource(source, file = "<test>") {
  if (typeof source !== "string") return [];
  const masked = maskNonCode(source);
  /** @type {Finding[]} */
  const findings = [];
  const specs = [
    [/(\.\s*only\s*\()/g, ".only(", 0],
    [/(^|[^A-Za-z0-9_$])(fit\s*\()/g, "fit(", 1],
    [/(^|[^A-Za-z0-9_$])(fdescribe\s*\()/g, "fdescribe(", 1],
  ];
  for (const [pattern, name, group] of specs) {
    for (const match of masked.matchAll(pattern)) {
      const markerAt = (match.index ?? 0) + (group === 0 ? 0 : (match[1]?.length ?? 0));
      findings.push({
        rule: "focused-test",
        file,
        line: lineNumberAt(source, markerAt),
        message: `focused test marker "${name}"`,
      });
    }
  }
  return sortFindings(findings);
}

/**
 * @param {string} dir
 * @param {string[]} out
 */
function collectFiles(dir, out) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.name === "node_modules") continue;
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(absolute, out);
    else if (entry.isFile()) out.push(absolute);
  }
}

/**
 * @param {string} rootDir
 * @param {string} absolute
 */
function repoPath(rootDir, absolute) {
  return relative(rootDir, absolute).split(sep).join("/");
}

/**
 * @param {string} rootDir
 * @returns {Report}
 */
export function auditRepository(rootDir) {
  /** @type {Finding[]} */
  const findings = [];
  const workflowDir = join(rootDir, ".github", "workflows");
  if (existsSync(workflowDir)) {
    const names = readdirSync(workflowDir).filter((name) => /\.ya?ml$/i.test(name)).sort();
    for (const name of names) {
      const absolute = join(workflowDir, name);
      let source = "";
      try {
        source = readFileSync(absolute, "utf8");
      } catch {
        findings.push(parseFinding(repoPath(rootDir, absolute)));
        continue;
      }
      findings.push(...checkWorkflowYaml(source, repoPath(rootDir, absolute)));
    }
  }
  /** @type {string[]} */
  const files = [];
  collectFiles(join(rootDir, "src", "tests"), files);
  for (const absolute of files) {
    if (!SOURCE_EXT.has(extname(absolute))) continue;
    let source = "";
    try {
      source = readFileSync(absolute, "utf8");
    } catch {
      continue;
    }
    findings.push(...checkTestSource(source, repoPath(rootDir, absolute)));
  }
  const sorted = sortFindings(findings);
  return { ok: sorted.length === 0, findings: sorted };
}

/**
 * @param {Report} report
 */
export function formatHuman(report) {
  if (report.ok) return "ci hygiene: no findings\n";
  const noun = report.findings.length === 1 ? "finding" : "findings";
  const lines = [`ci hygiene: ${report.findings.length} ${noun}`];
  for (const finding of report.findings) {
    lines.push(`${finding.file}:${finding.line} ${finding.rule} ${finding.message}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * @param {Report} report
 */
export function formatJson(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function defaultRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * @param {string[]} argv
 * @param {{ stdout?: { write: (chunk: string) => void }, stderr?: { write: (chunk: string) => void } }} [io]
 * @returns {number}
 */
export function runCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const writeOut = (chunk) => {
    stdout.write(chunk);
  };
  const writeErr = (chunk) => {
    stderr.write(chunk);
  };
  let root = defaultRoot();
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      writeOut("usage: node scripts/verify-ci-hygiene.mjs [--json] [--root dir]\n");
      return 0;
    }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const value = arg === "--root" ? argv[++i] : arg.slice("--root=".length);
      if (!value) {
        writeErr("missing value for --root\n");
        return 2;
      }
      root = value;
      continue;
    }
    writeErr(`unknown argument: ${arg}\n`);
    return 2;
  }
  if (!existsSync(root)) {
    writeErr(`repository root does not exist: ${root}\n`);
    return 2;
  }
  const report = auditRepository(root);
  writeOut(json ? formatJson(report) : formatHuman(report));
  return report.ok ? 0 : 1;
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (invokedDirectly()) process.exit(runCli(process.argv.slice(2)));
