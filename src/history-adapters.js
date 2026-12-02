'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const { isLearnableTool, toolTarget, toolPath } = require('./tool-learn');
const CODEX_ITEM_TYPES = new Set([
  'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output',
]);
const DEFAULT_OVERLAP_BYTES = 256 * 1024;
const FINGERPRINT_BYTES = 4096;
// `fs.readSync`'s length argument is an int32, so ONE call asking for more than
// 2 GiB wraps negative and throws with a message that names the wrapped value
// rather than the problem. MEASURED 2026-09-22 against a 2,266,973,030-byte
// Codex transcript on this box: `Received -2027994266`. The loop in `readRange`
// was already there; this is the cap that lets it do its job.
const READ_CHUNK_BYTES = 64 * 1024 * 1024;
// The most one scan will ingest from ONE file. A transcript that has grown by
// more than this catches up over consecutive scans rather than blocking a whole
// tick on gigabytes, and the cursor advances to exactly what was consumed, so
// nothing is skipped and the next scan resumes at a record boundary.
const DEFAULT_INGEST_BYTES = 64 * 1024 * 1024;
// A slice cut at the ingest cap has to end on a newline or a record would be
// halved. Where the cap lands mid-record we widen looking for a boundary, and
// this is where widening stops: past here the file has no usable boundary and
// is reported rather than guessed at.
const INGEST_HARD_MAX_BYTES = 256 * 1024 * 1024;
// How far back the reconcile will widen looking for a tool call whose result
// landed after the cursor. It used to re-read the whole file, which is what
// made a 2 GiB transcript cost 570 ms of every tick without ever finishing.
const RECONCILE_MAX_BYTES = 64 * 1024 * 1024;
// CODEX COMPRESSES ITS OLDER ROLLOUTS IN PLACE. MEASURED 2026-10-16 on the
// development box: nine of the seventeen rollouts had become
// `rollout-<ts>-<uuid>.jsonl.zst` (zstd, one frame, the content size declared in
// the frame header), in both `sessions/YYYY/MM/DD/` and `archived_sessions/`.
// Every compressed one was last written eight or more days earlier and every
// plain one within three, so it looks like idle time, not creation date (a plain
// rollout created 2026-10-02 was still being written on 10-14). Codex's own
// records go on naming the `.jsonl`:
// `state_5.sqlite` `threads.rollout_path` still ends in `.jsonl`, and the
// history store's cursor (`next_rollout_byte_offset`) equals the DECOMPRESSED
// size for all nine. A reader that took `.jsonl` only lost those threads, and the
// history-store check called them orphans: "scan degraded" for good, over a
// store that had diverged from nothing.
//
// So a `.jsonl.zst` is a transcript. It is decompressed whole into memory and
// read from there with exactly the logic a plain file gets (cursor, ingest cap,
// append, reconcile), through `readRange` taking the Buffer in place of a path.
// Node added `zlib.zstdDecompressSync` in v23.8.0 / v22.15.0; on an older runtime
// the file is reported `skipped` and never read, which is a property of the
// runtime, like the sqlite tier, and not an error. The ceiling is the widened
// read's, so no compressed transcript costs more memory than the worst plain
// read does: the largest measured is 170,042,613 bytes, decompressed in 0.5 s.
const COMPRESSED_SUFFIX = '.zst';
const COMPRESSED_MAX_BYTES = INGEST_HARD_MAX_BYTES;
const ZSTD_DECOMPRESS = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

function stringValue(value) {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function stableHash(...parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) {
    hash.update(String(part === undefined ? '' : part));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 24);
}

function defineParserOffsets(observation, callOffset, callEnd) {
  Object.defineProperties(observation, {
    _callOffset: { value: callOffset, enumerable: false },
    _callEnd: { value: callEnd, enumerable: false },
    _resultOffset: { value: undefined, writable: true, enumerable: false },
    _resultEnd: { value: undefined, writable: true, enumerable: false },
  });
}

// A file or fetch path is tested against managed policy here and then dropped;
// what survives is the RULE it matched, which is org policy rather than user
// data. Putting the path on the observation instead would have downgraded the
// invariant from "no path ever leaves the parser", which one assertion can
// check, to "no path is ever persisted", which every future consumer has to
// keep true. The matcher is injected so this module stays policy-ignorant, and
// a throwing or absent matcher simply yields no rule.
function matchManaged(options, tool, filePath) {
  const matcher = options && typeof options.probeMatcher === 'function'
    ? options.probeMatcher : null;
  if (!matcher || !filePath) return undefined;
  try {
    const rule = matcher(String(tool), String(filePath));
    return typeof rule === 'string' && rule ? rule : undefined;
  } catch { return undefined; }
}

function createObservation(fields) {
  const { source, tool, command } = fields;
  // A non-shell tool carries an opaque target rather than a command string.
  const kind = SHELL_TOOLS.has(tool) ? 'shell' : 'tool';
  if (kind === 'tool' && !isLearnableTool(tool)) return null;
  if (typeof command !== 'string' || !command.trim()) return null;
  const locationKey = fields.file || '<text>';
  const realCallId = stringValue(fields.callId);
  const effectiveCallId = realCallId || `${source}-synthetic-${stableHash(
    locationKey, fields.session, fields.callOffset, fields.commandIndex || 0, command,
  )}`;
  const identityParts = realCallId
    ? [source, fields.session, realCallId, fields.commandIndex || 0]
    : [source, locationKey, fields.session, effectiveCallId, fields.commandIndex || 0, command];
  const observation = {
    id: `${source}:${stableHash(...identityParts)}`,
    source,
    tool,
    command,
    status: 'unknown',
    callId: effectiveCallId,
  };
  if (kind === 'tool') observation.kind = kind;
  // The managed RULE a non-shell call matched, never the path that matched it.
  // Deliberately absent from `identityParts` above so existing observation
  // hashes do not move: adding this must not re-observe a counted corpus.
  if (fields.managedRule !== undefined) observation.managedRule = fields.managedRule;
  if (fields.timestamp !== undefined) observation.timestamp = fields.timestamp;
  if (fields.cwd !== undefined) observation.cwd = fields.cwd;
  if (fields.session !== undefined) observation.session = fields.session;
  defineParserOffsets(observation, fields.callOffset, fields.callEnd);
  return observation;
}

function mergeStatus(current, incoming) {
  if (incoming === 'failed') return 'failed';
  if (incoming === 'success' && current !== 'failed') return 'success';
  return current || 'unknown';
}

function applyResult(observation, result) {
  if (!observation || !result) return;
  observation.status = mergeStatus(observation.status, result.status);
  if (result.offset !== undefined) observation._resultOffset = result.offset;
  if (result.end !== undefined) observation._resultEnd = result.end;
}

// Offsets are byte-based so an append scanner can compare them with fs.stat.
//
// The split is on the newline BYTE rather than on a decoded string, because a
// decoded line no longer knows how many bytes it came from, and recovering that
// with `Buffer.byteLength` per line was 26% of this function's self time: 90.8
// -> 60.1 ms over a 19.5 MB corpus. Byte 10 and byte 13 cannot appear inside a
// multi-byte UTF-8 sequence, so slicing on them is decode-safe. A string caller
// is encoded once here rather than given a second code path, so the offsets
// stay byte-exact whichever way the parser is entered.
function parseJsonlRecords(text, options, onRecord) {
  const source = Buffer.isBuffer(text) ? text : Buffer.from(String(text == null ? '' : text), 'utf8');
  const baseOffset = Number.isFinite(options && options.baseOffset) ? options.baseOffset : 0;
  let offset = baseOffset;
  let start = 0;
  let index = 0;
  for (;;) {
    const newline = source.indexOf(10, start);
    const lineEnd = newline === -1 ? source.length : newline;
    const byteLength = (lineEnd - start) + (newline === -1 ? 0 : 1);
    const location = { offset, end: offset + byteLength, index };
    offset += byteLength;
    index += 1;
    const textEnd = lineEnd > start && source[lineEnd - 1] === 13 ? lineEnd - 1 : lineEnd;
    if (textEnd > start) {
      const line = source.toString('utf8', start, textEnd);
      if (line.trim()) {
        let record;
        try { record = JSON.parse(line); } catch { record = undefined; }
        if (isObject(record)) onRecord(record, location);
      }
    }
    if (newline === -1) break;
    start = newline + 1;
  }
}

function walkObjectBlocks(value, visitor, depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) walkObjectBlocks(entry, visitor, depth + 1);
    return;
  }
  visitor(value);
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') walkObjectBlocks(child, visitor, depth + 1);
  }
}

function numericExitCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

// Codex reports how a script went in words even when it reports no exit code,
// and that wording was the single largest source of discarded evidence: an
// `unknown` outcome is dropped as not-evidence without even a stored
// observation hash. Measured on this machine's Codex corpus, 60 recent session
// files and 4,259 tool outputs: 2,316 resolved by an exit code, and **854**
// carried only this wording, which is 27% of everything resolvable.
//
// Treating `completed` as success is an inference, so it was checked rather
// than assumed. Across every output where BOTH the wording and an exit code
// appear, `completed` coincided with exit 0 thirteen times and with a nonzero
// code **zero** times. Note that `test/history-adapters.test.js` deliberately
// fixtures `Script completed` alongside `Exit code: 1`; that combination did
// not occur in the corpus, and it does not matter here regardless, because
// every caller checks for an explicit code first and only falls back to this.
function scriptWordingStatus(value) {
  const match = /\bScript\s+(completed|failed)\b/i.exec(value);
  if (!match) return 'unknown';
  return match[1].toLowerCase() === 'completed' ? 'success' : 'failed';
}

function structuredResultStatus(value, options = {}, depth = 0, seen = new Set()) {
  if (depth > 8 || value === null || value === undefined) return 'unknown';
  if (typeof value === 'string') {
    if (!options.inspectText) return 'unknown';
    const patterns = [
      /\bprocess\s+exited\s+with\s+(?:exit\s+)?code\s*:?\s*(-?\d+)\b/i,
      /\bexit(?:ed)?\s+(?:with\s+)?code\s*[:=]\s*(-?\d+)\b/i,
      /\bexit_code\s*[:=]\s*(-?\d+)\b/i,
      // The quote class was `[']`, a one-member class holding only an
      // apostrophe, where `['"]` was meant. So the double-quoted spelling that
      // `JSON.stringify` produces matched none of these, and the bare
      // `exit_code` pattern above cannot cover it either, because the closing
      // quote sits between the key and the colon and `\s*` will not consume
      // it. Measured: 43 outputs in the local corpus carry the quoted form.
      /['"]exit_code['"]\s*:\s*(-?\d+)\b/i,
      /['"]exitCode['"]\s*:\s*(-?\d+)\b/i,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(value);
      if (match) return Number(match[1]) === 0 ? 'success' : 'failed';
    }
    // An explicit code always wins; this is only reached when there is none.
    return scriptWordingStatus(value);
  }
  if (!isObject(value) && !Array.isArray(value)) return 'unknown';
  if (seen.has(value)) return 'unknown';
  seen.add(value);
  if (Array.isArray(value)) {
    let status = 'unknown';
    for (const entry of value) {
      status = mergeStatus(status, structuredResultStatus(entry, options, depth + 1, seen));
    }
    return status;
  }
  const failureFlags = ['is_error', 'isError', 'failed', 'interrupted', 'timed_out', 'timedOut'];
  if (failureFlags.some((key) => value[key] === true)) return 'failed';
  if (value.success === false || value.ok === false) return 'failed';
  for (const key of ['exit_code', 'exitCode', 'status_code', 'statusCode', 'returncode', 'returnCode']) {
    const code = numericExitCode(value[key]);
    if (code !== undefined) return code === 0 ? 'success' : 'failed';
  }
  const statusWord = typeof value.status === 'string' ? value.status.toLowerCase() : '';
  if (['failed', 'failure', 'error', 'errored', 'cancelled', 'canceled', 'timed_out'].includes(statusWord)) {
    return 'failed';
  }
  if (value.success === true || value.ok === true || ['success', 'succeeded'].includes(statusWord)) {
    return 'success';
  }
  let status = 'unknown';
  for (const [key, child] of Object.entries(value)) {
    const inspectText = options.inspectText && ['output', 'text', 'content', 'message', 'result'].includes(key);
    if ((child !== null && typeof child === 'object') || (inspectText && typeof child === 'string')) {
      status = mergeStatus(status, structuredResultStatus(child, options, depth + 1, seen));
    }
  }
  return status;
}

function claudeMessageCandidates(record) {
  const candidates = [];
  const add = (value) => {
    if (isObject(value) && !candidates.includes(value)) candidates.push(value);
  };
  add(record.message);
  add(record.payload && record.payload.message);
  if (record.role || Array.isArray(record.content)) add(record);
  return candidates;
}

function claudeMetadata(record, message, state, options) {
  const payload = isObject(record.payload) ? record.payload : {};
  return {
    session: firstDefined(
      stringValue(record.sessionId), stringValue(record.session_id),
      stringValue(payload.sessionId), stringValue(payload.session_id),
      state.session, stringValue(options.session),
    ),
    cwd: firstDefined(
      stringValue(record.cwd), stringValue(payload.cwd), stringValue(message && message.cwd),
      state.cwd, stringValue(options.cwd),
    ),
    timestamp: firstDefined(record.timestamp, payload.timestamp, message && message.timestamp),
  };
}

function classifyClaudeResult(block, supplement) {
  if (block && (block.is_error === true || block.isError === true)) return 'failed';
  const structured = structuredResultStatus(supplement, { inspectText: false });
  if (structured !== 'unknown') return structured;
  if (block && (block.is_error === false || block.isError === false)) return 'success';
  // tool_result/toolUseResult is written only after execution. Explicit errors
  // above still win; otherwise its presence is Claude's completion signal.
  if (block || supplement !== undefined) return 'success';
  return 'unknown';
}

function parseClaudeJsonl(text, options = {}) {
  const observations = [];
  const calls = new Map();
  const results = new Map();
  const state = { session: stringValue(options.session), cwd: stringValue(options.cwd) };
  const file = stringValue(options.file) || stringValue(options.path);

  parseJsonlRecords(text, options, (record, location) => {
    const payload = isObject(record.payload) ? record.payload : {};
    state.session = firstDefined(
      stringValue(record.sessionId), stringValue(record.session_id),
      record.type === 'session_meta' ? stringValue(payload.id) : undefined, state.session,
    );
    state.cwd = firstDefined(stringValue(record.cwd), stringValue(payload.cwd), state.cwd);

    const messages = claudeMessageCandidates(record);
    for (const message of messages) {
      const role = String(firstDefined(message.role, message.type, record.type, '')).toLowerCase();
      const isAssistant = role === 'assistant' || String(record.type || '').toLowerCase() === 'assistant';
      if (!isAssistant || !Array.isArray(message.content)) continue;
      let blockIndex = 0;
      walkObjectBlocks(message.content, (block) => {
        if (block.type !== 'tool_use') return;
        const shell = SHELL_TOOLS.has(block.name);
        if (!shell && !isLearnableTool(block.name)) return;
        const metadata = claudeMetadata(record, message, state, options);
        const observation = createObservation({
          source: 'claude',
          tool: block.name,
          command: shell ? (block.input && block.input.command)
            : toolTarget(block.name, block.input),
          managedRule: shell ? undefined
            : matchManaged(options, block.name, toolPath(block.name, block.input)),
          callId: firstDefined(block.id, block.tool_use_id, block.toolUseId, block.call_id, block.callId),
          timestamp: metadata.timestamp,
          cwd: metadata.cwd,
          session: metadata.session,
          file,
          callOffset: location.offset,
          callEnd: location.end,
          commandIndex: blockIndex,
        });
        blockIndex += 1;
        if (!observation) return;
        const key = `${observation.callId}\0${observation.command}`;
        if (calls.has(key)) return;
        calls.set(key, observation);
        observations.push(observation);
        const priorResult = results.get(observation.callId);
        if (priorResult) applyResult(observation, priorResult);
      });
    }

    const recordSupplement = firstDefined(record.toolUseResult, payload.toolUseResult);
    const resultBlocks = [];
    for (const message of messages) {
      if (!Array.isArray(message.content)) continue;
      walkObjectBlocks(message.content, (block) => {
        if (block.type === 'tool_result') resultBlocks.push(block);
      });
    }
    if (record.type === 'tool_result') resultBlocks.push(record);

    for (const block of resultBlocks) {
      const callId = stringValue(firstDefined(
        block.tool_use_id, block.toolUseId, block.call_id, block.callId,
        record.tool_use_id, record.toolUseId,
      ));
      if (!callId) continue;
      const result = {
        status: classifyClaudeResult(block, firstDefined(block.toolUseResult, recordSupplement)),
        offset: location.offset,
        end: location.end,
      };
      const previous = results.get(callId);
      if (previous) result.status = mergeStatus(previous.status, result.status);
      results.set(callId, result);
      for (const observation of calls.values()) {
        if (observation.callId === callId) applyResult(observation, result);
      }
    }

    // Some versions use a keyed, direct toolUseResult without a content block.
    if (recordSupplement !== undefined && resultBlocks.length === 0) {
      const resultObject = isObject(recordSupplement) ? recordSupplement : {};
      const callId = stringValue(firstDefined(
        resultObject.tool_use_id, resultObject.toolUseId, resultObject.call_id,
        resultObject.callId, record.tool_use_id, record.toolUseId,
      ));
      if (callId) {
        const result = {
          status: classifyClaudeResult(undefined, recordSupplement),
          offset: location.offset,
          end: location.end,
        };
        results.set(callId, result);
        for (const observation of calls.values()) {
          if (observation.callId === callId) applyResult(observation, result);
        }
      }
    }
  });
  return observations;
}

function isIdentifierStart(char) {
  return typeof char === 'string' && /[A-Za-z_$]/.test(char);
}

function isIdentifierPart(char) {
  return typeof char === 'string' && /[A-Za-z0-9_$]/.test(char);
}

function readIdentifier(source, start) {
  if (!isIdentifierStart(source[start])) return null;
  let end = start + 1;
  while (end < source.length && isIdentifierPart(source[end])) end += 1;
  return { value: source.slice(start, end), end };
}

function skipTrivia(source, start) {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index])) { index += 1; continue; }
    if (source[index] === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index + 2);
      return newline === -1 ? source.length : skipTrivia(source, newline + 1);
    }
    if (source[index] === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2);
      return close === -1 ? source.length : skipTrivia(source, close + 2);
    }
    break;
  }
  return index;
}

function readJsStringLiteral(source, start) {
  const quote = source[start];
  const quoteCode = quote && quote.charCodeAt(0);
  const slash = String.fromCharCode(92);
  if (![34, 39, 96].includes(quoteCode)) return null;
  let value = '';
  let valid = true;
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === quote) return { value: valid ? value : undefined, valid, end: index + 1 };
    if (quoteCode === 96 && char === '$' && source[index + 1] === '{') valid = false;
    if (char !== slash) { value += char; index += 1; continue; }
    index += 1;
    if (index >= source.length) break;
    const escaped = source[index];
    const simpleCodes = { b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, 0: 0 };
    if (Object.prototype.hasOwnProperty.call(simpleCodes, escaped)) {
      value += String.fromCharCode(simpleCodes[escaped]);
      index += 1;
    } else if (escaped.charCodeAt(0) === 10) {
      index += 1;
    } else if (escaped.charCodeAt(0) === 13) {
      index += source.charCodeAt(index + 1) === 10 ? 2 : 1;
    } else if (escaped === 'x' || escaped === 'u') {
      const length = escaped === 'x' ? 2 : 4;
      const hex = source.slice(index + 1, index + 1 + length);
      if (!new RegExp('^[0-9A-Fa-f]{' + length + '}$').test(hex)) valid = false;
      else value += String.fromCharCode(parseInt(hex, 16));
      index += 1 + length;
    } else {
      value += escaped;
      index += 1;
    }
  }
  return { value: undefined, valid: false, end: source.length };
}

function isQuote(char) {
  return typeof char === 'string' && [34, 39, 96].includes(char.charCodeAt(0));
}

function findShellProperties(source, objectStart) {
  let index = objectStart + 1;
  let curly = 1;
  let paren = 0;
  let bracket = 0;
  let atPropertyStart = true;
  const properties = {};
  while (index < source.length && curly > 0) {
    index = skipTrivia(source, index);
    if (index >= source.length) break;
    const char = source[index];
    if (curly === 1 && paren === 0 && bracket === 0 && atPropertyStart) {
      // Either can replace cmd or shell. Their runtime value is unknowable
      // without evaluating the script, so a literal earlier property is not proof.
      if (char === '[' || source.startsWith('...', index)) return null;
      let key;
      let keyEnd = index;
      if (isQuote(char) && char.charCodeAt(0) !== 96) {
        const literal = readJsStringLiteral(source, index);
        if (!literal) return null;
        key = literal.valid ? literal.value : undefined;
        keyEnd = literal.end;
      } else {
        const identifier = readIdentifier(source, index);
        if (identifier) { key = identifier.value; keyEnd = identifier.end; }
      }
      if (key !== undefined) {
        const colon = skipTrivia(source, keyEnd);
        if (source[colon] === ':') {
          const valueStart = skipTrivia(source, colon + 1);
          if (NESTED_COMMAND_KEYS.has(key) || key === 'shell') {
            if (!isQuote(source[valueStart])) return null;
            const literal = readJsStringLiteral(source, valueStart);
            if (!literal || !literal.valid) return null;
            const afterValue = skipTrivia(source, literal.end);
            if (source[afterValue] !== ',' && source[afterValue] !== '}') return null;
            properties[key] = literal.value;
          }
          index = valueStart;
          atPropertyStart = false;
          continue;
        }
        // Shorthand and methods named shell/cmd are not literal arguments.
        if (NESTED_COMMAND_KEYS.has(key) || key === 'shell') return null;
      }
      atPropertyStart = false;
    }
    if (isQuote(char)) {
      const literal = readJsStringLiteral(source, index);
      index = literal ? literal.end : source.length;
      continue;
    }
    if (char === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      index = skipTrivia(source, index);
      continue;
    }
    if (char === '{') curly += 1;
    else if (char === '}') curly -= 1;
    else if (char === '(') paren += 1;
    else if (char === ')') paren = Math.max(0, paren - 1);
    else if (char === '[') bracket += 1;
    else if (char === ']') bracket = Math.max(0, bracket - 1);
    else if (char === ',' && curly === 1 && paren === 0 && bracket === 0) atPropertyStart = true;
    index += 1;
  }
  if (curly !== 0) return null;
  const command = properties.command ?? properties.cmd;
  return typeof command === 'string' && command.trim()
    ? { command, shell: properties.shell } : null;
}

// Tiny lexer for the generated functions.exec shape. It never evaluates JS;
// variables, concatenation, interpolation, and computed properties are rejected.
//
// Codex has shipped two names for the nested shell entry point, and
// `src/auto-learn.js:8-11#COMMAND_TOOLS` already knows both. This module
// knew only the older one, so a 0.153.x rollout — whose generated body calls
// `tools.exec_command({ cmd: "..." })` — extracted nothing, and since the
// extractor is the only way a `custom_tool_call` becomes an observation, the
// whole Codex corpus produced ZERO observations in every mode. Verified on a
// real rollout, and silent: an empty command list is indistinguishable here
// from a script that ran no shell at all.
//
// The two names spell the command differently (`command` vs `cmd`), and both
// spellings are accepted for both names on purpose. An accepted spelling that
// never occurs costs one set lookup; a missing one costs the entire corpus, as
// above, with no error anywhere to say so.
const NESTED_SHELL_METHODS = new Set(['shell_command', 'exec_command']);
const NESTED_COMMAND_KEYS = new Set(['command', 'cmd']);
// The same two names again, for the NON-nested shape: a plain `function_call`
// carrying the command in its arguments rather than a generated script that
// calls `tools.exec_command(...)`. `src/auto-learn.js:8-11#COMMAND_TOOLS` has known both
// names for as long as the nested extractor has; this reader knew only
// `shell_command`, so a rollout emitting `exec_command` directly yielded no
// observation at all and looked exactly like a session that ran no shell.
//
// Fresh Codex 0.145.0 runs now verify direct `exec_command` and its later
// `write_stdin` completion, including successful and nonzero exits. The runtime
// probe is scripts/check-codex-wait-runtime.js; direct `shell_command` has its
// own earlier runtime coverage. Both argument spellings remain supported.
// This does not imply support for arbitrary custom tool wrappers. Continued
// code-mode `exec` cells, finished by `wait`, got their own evidence on 0.161.0
// and are joined by codeModeJoin (2026-10-13).
const CODEX_FUNCTION_SHELL_NAMES = new Set([
  'shell_command', 'functions.shell_command', 'exec_command', 'functions.exec_command',
]);
const NESTED_SHELL_CALL_RE = new RegExp(
  `\\btools\\s*\\.\\s*(?:${[...NESTED_SHELL_METHODS].join('|')})\\s*\\(`,
);

function extractNestedShellCalls(jsSource) {
  const source = typeof jsSource === 'string' ? jsSource : '';
  const commands = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (isQuote(char)) {
      const literal = readJsStringLiteral(source, index);
      index = literal ? literal.end : source.length;
      continue;
    }
    if (char === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      index = skipTrivia(source, index);
      continue;
    }
    const toolsIdentifier = readIdentifier(source, index);
    if (!toolsIdentifier || toolsIdentifier.value !== 'tools') {
      index += toolsIdentifier ? toolsIdentifier.value.length : 1;
      continue;
    }
    let cursor = skipTrivia(source, toolsIdentifier.end);
    if (source[cursor] !== '.') { index = toolsIdentifier.end; continue; }
    cursor = skipTrivia(source, cursor + 1);
    const method = readIdentifier(source, cursor);
    if (!method || !NESTED_SHELL_METHODS.has(method.value)) { index = toolsIdentifier.end; continue; }
    cursor = skipTrivia(source, method.end);
    if (source[cursor] !== '(') { index = method.end; continue; }
    cursor = skipTrivia(source, cursor + 1);
    if (source[cursor] !== '{') { index = cursor; continue; }
    const call = findShellProperties(source, cursor);
    if (call) commands.push(call);
    index = cursor + 1;
  }
  return commands;
}

function extractNestedShellCommands(jsSource) {
  return extractNestedShellCalls(jsSource).map((call) => call.command);
}

function maskJsCode(source) {
  const text = String(source || '');
  const masked = text.split('');
  let index = 0;
  while (index < text.length) {
    if (isQuote(text[index])) {
      const literal = readJsStringLiteral(text, index);
      const end = literal ? literal.end : text.length;
      for (let cursor = index; cursor < end; cursor++) masked[cursor] = ' ';
      index = end;
      continue;
    }
    if (text[index] === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index + 2);
      const end = newline === -1 ? text.length : newline;
      for (let cursor = index; cursor < end; cursor++) masked[cursor] = ' ';
      index = end;
      continue;
    }
    if (text[index] === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2);
      const end = close === -1 ? text.length : close + 2;
      for (let cursor = index; cursor < end; cursor++) masked[cursor] = ' ';
      index = end;
      continue;
    }
    index += 1;
  }
  return masked.join('');
}

function customExecCanAttributeSuccess(jsSource, commands) {
  if (!Array.isArray(commands) || commands.length !== 1) return false;
  const code = maskJsCode(jsSource);
  // A second call with dynamic arguments or an unsupported shell is still a
  // second execution. Dropping it from observations must not bless the first.
  if ([...code.matchAll(new RegExp(NESTED_SHELL_CALL_RE.source, 'g'))].length !== 1) return false;
  if (/\b(?:catch|class|do|else|exit|finally|for|function|if|switch|try|while|with)\b|&&|\|\||=>|\?/.test(code)) {
    return false;
  }
  // Both nested names, for the reason given at NESTED_SHELL_METHODS. Teaching
  // the extractor alone would have surfaced the calls with success permanently
  // unattributable, so `counts.success` would stay at zero and auto-safe would
  // still never fire on a Codex-only corpus.
  const call = NESTED_SHELL_CALL_RE.exec(code);
  if (!call || !/\bawait\s*$/.test(code.slice(0, call.index))) return false;
  let curlyDepth = 0;
  for (let index = 0; index < call.index; index++) {
    if (code[index] === '{') curlyDepth += 1;
    else if (code[index] === '}') curlyDepth = Math.max(0, curlyDepth - 1);
  }
  return curlyDepth === 0;
}

// ── Code-mode cells that run more than one command (2026-10-20) ──────────────
//
// MEASURED 2026-10-20 on the live-hook box, Codex 0.162.0-alpha.17.2 (VS Code) and
// 0.163.0-alpha.10.2 (desktop), code mode on. A nested `tools.exec_command(...)`
// returns an object, and a script that prints it writes it as a JSON part of the
// cell's output:
//   {"chunk_id":"860c8f","wall_time_seconds":0.26,"exit_code":0,"original_token_count":4567,"output":"..."}
// (inside {"i":0,"status":"fulfilled","value":{...}} when the script printed a
// Promise.allSettled). 0.161.0 printed the same result as text with an "Exit code: N"
// line, which nestedShellStatuses reads. One day's sessions held 1,681 cells: 303 ran
// several literal commands with every result printed at exit_code 0, and all of them
// read `unknown`, because success was credited only to a cell with one call site.
// That was about half the day's commands, and most of its approved escalations.
//
// THE RULE (customExecRunsSucceeded). A cell's commands are credited from these
// results only when they account for every execution and every one exited 0:
//   - every call site in the script is a literal command this reader extracted (a
//     dynamic one is an execution nothing can name), and each became an observation;
//   - with one call site, any number of results: every run was that literal command;
//   - with several, nothing before the last call site can repeat or skip one (no
//     loop, branch or callback), so each site ran at most once, and there are exactly
//     as many results as sites, so each ran once.
// A refused cell is never credited. A failed result still fails the cell, as any
// failure did; a pending one (a session_id and no exit_code) still credits nothing.
// Results are read only from a part that is wholly a JSON value, and only from an
// object carrying both an integer exit_code and a numeric wall_time_seconds, the
// result's own fields. A command's stdout is a string inside `output`, never parsed.
const CODE_MODE_RUN_BLOCKERS = /\b(?:catch|class|do|else|exit|finally|for|function|if|switch|try|while|with)\b|&&|\|\||=>|\?/;

function customExecRunShape(jsSource, commands) {
  const code = maskJsCode(jsSource);
  const sites = [...code.matchAll(new RegExp(NESTED_SHELL_CALL_RE.source, 'g'))];
  const last = sites.length ? sites[sites.length - 1].index : 0;
  return {
    sites: sites.length,
    extracted: Array.isArray(commands) ? commands.length : 0,
    straightBeforeLast: !CODE_MODE_RUN_BLOCKERS.test(code.slice(0, last)),
  };
}

function execResultStatuses(output) {
  const statuses = [];
  for (const part of Array.isArray(output) ? output : [output]) {
    const text = typeof part === 'string' ? part : (isObject(part) && typeof part.text === 'string' ? part.text : null);
    if (text === null) continue;
    const trimmed = text.trim();
    if (!/^[[{]/.test(trimmed)) continue;
    let value;
    try { value = JSON.parse(trimmed); } catch { continue; }
    collectExecResults(value, statuses, 0);
  }
  return statuses;
}

function collectExecResults(value, statuses, depth) {
  if (depth > 6 || value === null || typeof value !== 'object') return;
  if (!Array.isArray(value) && Number.isInteger(value.exit_code) && typeof value.wall_time_seconds === 'number') {
    statuses.push(value.exit_code === 0 ? 'success' : 'failed');
    return;
  }
  for (const child of Array.isArray(value) ? value : Object.values(value)) collectExecResults(child, statuses, depth + 1);
}

function customExecRunsSucceeded(group, runs) {
  const shape = group._execShape;
  if (!shape || !runs.length || !runs.every((status) => status === 'success')) return false;
  if (shape.sites !== shape.extracted || group.length !== shape.extracted) return false;
  if (shape.sites === 1) return true;
  return shape.straightBeforeLast && runs.length === shape.sites;
}

// Exit-code lines if there are any, otherwise Codex's wording. Deliberately a
// whole-payload fallback rather than a per-string one, because a single
// execution emits BOTH a `Script completed` summary and an `Output:` block
// carrying `Exit code: 0`. Collecting from each string independently pushed two
// statuses for one command, and the attribution logic then refused the pair as
// a count mismatch, which is the right call on wrong input. Evidence is only
// added where there was none.
function nestedShellStatuses(value) {
  const codes = explicitNestedShellStatuses(value);
  if (codes.length) return codes;
  return scriptWordingStatuses(value);
}

function scriptWordingStatuses(value, statuses = [], depth = 0) {
  if (depth > 8 || value == null) return statuses;
  if (typeof value === 'string') {
    const status = scriptWordingStatus(value);
    if (status !== 'unknown') statuses.push(status);
    return statuses;
  }
  if (Array.isArray(value)) {
    for (const item of value) scriptWordingStatuses(item, statuses, depth + 1);
    return statuses;
  }
  if (isObject(value)) {
    for (const child of Object.values(value)) scriptWordingStatuses(child, statuses, depth + 1);
  }
  return statuses;
}

function explicitNestedShellStatuses(value, statuses = [], depth = 0) {
  if (depth > 8 || value == null) return statuses;
  if (typeof value === 'string') {
    const match = /(?:^|\r?\n)\s*Exit code:\s*(-?\d+)\b/i.exec(value);
    if (match) statuses.push(Number(match[1]) === 0 ? 'success' : 'failed');
    return statuses;
  }
  if (Array.isArray(value)) {
    for (const item of value) explicitNestedShellStatuses(item, statuses, depth + 1);
    return statuses;
  }
  if (isObject(value)) {
    for (const child of Object.values(value)) explicitNestedShellStatuses(child, statuses, depth + 1);
  }
  return statuses;
}

function jsonObject(value) {
  if (isObject(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function codexItems(record) {
  const items = [];
  const add = (item) => {
    if (isObject(item) && CODEX_ITEM_TYPES.has(item.type) && !items.includes(item)) items.push(item);
  };
  if (record.type === 'response_item') add(record.payload);
  add(record);
  add(record.payload);
  add(record.item);
  if (isObject(record.payload)) add(record.payload.item);
  return items;
}

function codexTool(options, shell) {
  if (shell !== undefined) {
    if (typeof shell !== 'string') return null;
    const executable = shell.trim().replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (/^bash(?:\.exe)?$/.test(executable)) return 'Bash';
    if (/^(?:powershell|pwsh)(?:\.exe)?$/.test(executable)) return 'PowerShell';
    // cmd.exe and other shells have no grammar in the learner. They must not
    // inherit the host's PowerShell/Bash parser merely because they ran there.
    return null;
  }
  // `tool` is the only override; test/codex-history-shell.test.js pins Bash on
  // win32 through it. A `defaultTool` leg used to follow, fed by two
  // scanHistoryFiles forwards that nothing upstream ever set -- no manager, CLI,
  // script or test supplier (tree-wide grep, 2026-10-13) -- so all three went.
  if (SHELL_TOOLS.has(options.tool)) return options.tool;
  return (options.platform || process.platform) === 'win32' ? 'PowerShell' : 'Bash';
}

function classifyCodexOutput(item) {
  return structuredResultStatus(item, { inspectText: true });
}

function pendingShellResult(value, depth = 0) {
  if (depth > 8 || value == null) return false;
  if (typeof value === 'string') {
    const parsed = jsonObject(value);
    if (parsed) return pendingShellResult(parsed, depth + 1);
    return /(?:^|\r?\n)\s*Process running with session ID\s+\d+\b/i.test(value);
  }
  if (Array.isArray(value)) return value.some((entry) => pendingShellResult(entry, depth + 1));
  if (!isObject(value)) return false;
  // A terminal process result can carry its old session ID. Its stdout is not
  // another tool result, so do not interpret text inside it as a running process.
  if (numericExitCode(value.exit_code) !== undefined || numericExitCode(value.exitCode) !== undefined) return false;
  if (value.session_id != null && Object.prototype.hasOwnProperty.call(value, 'output')) return true;
  return Object.values(value).some((child) => pendingShellResult(child, depth + 1));
}

function codexProcessId(value) {
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

// Direct unified-exec results put process metadata before Output. Stdout can
// itself contain convincing exit/session lines, so it cannot supply a binding
// or an outcome for a later write_stdin call.
function codexProcessResult(value) {
  const object = jsonObject(value);
  if (object) {
    const sessionId = codexProcessId(object.session_id);
    const exit = object.exit_code ?? object.exitCode;
    if (Number.isSafeInteger(exit)) return { sessionId, status: exit === 0 ? 'success' : 'failed' };
    return sessionId !== null && Object.prototype.hasOwnProperty.call(object, 'output')
      ? { sessionId, pending: true } : null;
  }
  if (typeof value !== 'string') return null;
  const header = value.replace(/\r\n/g, '\n').split(/(?:^|\n)(?:Output|Final output):[^\n]*(?:\n|$)/, 1)[0];
  if (!/^(?:Chunk ID: [^\n]+\n|Process (?:running|exited) )/.test(header)) return null;
  const running = [...header.matchAll(/^Process running with session ID (\d+)\s*$/gm)];
  const exited = [...header.matchAll(/^Process exited with code (-?\d+)\s*$/gm)];
  if (running.length + exited.length !== 1) return null;
  if (running.length) {
    const sessionId = codexProcessId(Number(running[0][1]));
    return sessionId === null ? null : { sessionId, pending: true };
  }
  const exit = Number(exited[0][1]);
  return Number.isSafeInteger(exit) ? { status: exit === 0 ? 'success' : 'failed' } : null;
}

function applyCodexProcessResults(directCalls, waitCalls, outputs, observations, extraUnresolved = []) {
  const key = (scope, id) => JSON.stringify([scope, id]);
  const byCall = new Map();
  for (const output of outputs) {
    const callKey = key(output.scope, output.callId);
    if (!byCall.has(callKey)) byCall.set(callKey, []);
    byCall.get(callKey).push(output);
  }
  const owners = new Map();
  const groupProcesses = new Map();
  const directKeys = new Set();
  const directSignatures = new Map();
  for (const { scope, callId, command, tool } of directCalls) {
    const callKey = key(scope, callId);
    if (!directSignatures.has(callKey)) directSignatures.set(callKey, new Set());
    directSignatures.get(callKey).add(JSON.stringify([command, tool]));
  }
  const ambiguousGroups = new Set();
  for (const { scope, callId, group } of directCalls) {
    directKeys.add(key(scope, callId));
    if (directSignatures.get(key(scope, callId)).size !== 1) ambiguousGroups.add(group);
    if (group.length !== 1 || group._customExec) continue;
    for (const output of byCall.get(key(scope, callId)) || []) {
      if (!output.process?.pending) continue;
      const processKey = key(scope, output.process.sessionId);
      if (!owners.has(processKey)) owners.set(processKey, new Set());
      owners.get(processKey).add(group);
      if (!groupProcesses.has(group)) groupProcesses.set(group, new Set());
      groupProcesses.get(group).add(processKey);
    }
  }
  const waits = new Map();
  for (const wait of waitCalls) {
    const callKey = key(wait.scope, wait.callId);
    if (!waits.has(callKey)) waits.set(callKey, []);
    waits.get(callKey).push(wait);
  }
  const processResults = new Map();
  const unresolved = [];
  for (const [callKey, definitions] of waits) {
    const signatures = new Set(definitions.map((wait) => JSON.stringify([wait.sessionId, wait.interactive])));
    for (const wait of definitions) {
      const processKey = key(wait.scope, wait.sessionId);
      if (!processResults.has(processKey)) processResults.set(processKey, { unsafe: false, results: [] });
      const process = processResults.get(processKey);
      if (wait.interactive || signatures.size !== 1 || directKeys.has(callKey)) process.unsafe = true;
      const results = byCall.get(callKey) || [];
      if (!owners.has(processKey) && results.length) {
        unresolved.push({ callId: wait.callId, resultEnd: Math.max(...results.map((result) => result.end)) });
      }
      for (const result of results) {
        const metadata = result.process;
        if (!metadata) continue;
        if (metadata.sessionId != null && metadata.sessionId !== wait.sessionId) process.unsafe = true;
        if (metadata.status) process.results.push({ status: metadata.status, offset: result.offset, end: result.end });
      }
    }
  }
  for (const [processKey, process] of processResults) {
    const groups = owners.get(processKey);
    if (process.unsafe || !groups || groups.size !== 1) continue;
    const [group] = groups;
    if (ambiguousGroups.has(group) || groupProcesses.get(group).size !== 1) continue;
    for (const result of process.results) applyResult(group[0], result);
  }
  // A wait can be in the overlap while its originating exec is outside it.
  // This transient parse metadata asks the existing bounded reconciliation to
  // reach that origin without persisting process IDs, commands or paths. Code-
  // mode `wait` results whose cell the slice did not contain join the same list
  // (codeModeJoin below, 2026-10-13).
  Object.defineProperty(observations, '_codexUnmatchedWaits', { value: [...unresolved, ...extraUnresolved] });
}

// ── Code-mode cells continued by `wait` ──────────────────────────────────────
//
// MEASURED 2026-10-13 on codex-cli 0.161.0, Windows, `code_mode` enabled only in
// an isolated home (scripts/check-codex-code-mode-runtime.js; the sanitized
// sequence session is test/fixtures/codex-code-mode-rollout-sanitized.jsonl).
// An `exec` cell that finishes inside its own window returns "Script completed"
// plus the nested exec_command JSON as its own custom_tool_call_output, and the
// group logic above credits it. A cell that does not returns
//   "Script running with cell ID N\nWall time ...\nOutput:\n"
// and its outcome arrives later as the FUNCTION_CALL_OUTPUT of a `wait` call --
// keyed by the wait's own call id, linked to the cell only by N in the yield
// text and in the wait's `cell_id` argument. IDs are allocated per session in
// order, completed cells included (1..6 in the fixture), so N names a cell only
// within one session. A wait may itself yield again with the same text while the
// cell runs on (three waits for cell 5), and `terminate: true` stops the cell,
// whose result is then "Script terminated" (cell 6). Until this join the parser
// left every continued cell `unknown`: safe, and no evidence at all.
//
// THE JOIN. A cell opens on its yield and is keyed by (session, N). A wait's
// result binds to the single open, unambiguous cell with that key:
//   - a result that yields again keeps the cell open and decides nothing;
//   - a terminal result closes it, and the cell's own output plus every result
//     bound to it are applied as ONE result through applyCodexGroupResult, the
//     rule a directly completed cell already meets (one nested shell call, a
//     success-attributable script, one success status, nothing pending);
//   - `terminate` -- the argument, or a "Script terminated" result -- closes the
//     cell and applies nothing: a stopped cell has no outcome, and its command
//     neither succeeded nor failed by itself;
//   - the runtime's own "exec cell N not found" (codeModeMissingCell below)
//     closes every open cell with that key and applies nothing: the wait
//     reached no cell at all;
//   - a refusal of the cell's nested command (codeModeRefused below) is
//     terminal and carries no status: the command never ran, so the cell
//     closes on whatever its other parts said, which for a refused cell is
//     nothing (2026-10-13);
//   - two open cells with one key (a fork's copied history, a resume that
//     restarts allocation, a hand-edited file) make every wait for that key
//     ambiguous, and it is withheld; so is a wait whose own definitions disagree,
//     one for a key with no open cell, and a repeated yield naming another cell.
//
// ACROSS TURNS, RESUMES AND FORKS. MEASURED 2026-10-13 on codex-cli 0.161.0,
// Windows (scripts/check-codex-code-mode-runtime.js, the continuity cases; the
// sanitized rollouts are test/fixtures/codex-code-mode-continuity-sanitized.jsonl):
//   - a cell left running at the end of a turn survives into the next turn of
//     the same process, and its ID sequence continues (1, then 2);
//   - a resume into a NEW process -- app-server thread/resume, with or without
//     overrides, and `codex exec resume` -- appends to the SAME rollout file,
//     writes no new session_meta, and restarts allocation at 1, so (session, N)
//     names two cells in one file. The old runtime and every cell it ran are
//     gone: a cell left running is killed at shutdown (its nested command is
//     recorded failed, exit -1), and a later wait for its ID gets "not found".
//     A resume inside the SAME process (also after thread/unsubscribe) keeps
//     the runtime: the cell survives and allocation continues;
//   - thread/fork starts a new file whose one session_meta is the fork's own
//     (`forked_from_id` = the parent), with none of the parent's items copied,
//     and the fork allocates from 1 while the parent continues its own
//     sequence; a wait in the fork for a parent's cell gets "not found".
// So the key needs no resume epoch. A closed cell never collides with a later
// one of the same ID (a resumed session whose cells all finished reads
// exactly), and a cell left open at a reload is closed by the runtime's own
// "not found" the first time anything waits on its ID. What remains is a cell
// left open at a reload whose ID the new runtime hands to a new cell before
// anything waits on the old one: two open cells, one key, both withheld. That
// loses the new cell's outcome and never credits either cell. The one record a
// reload writes, `event_msg/thread_settings_applied`, cannot serve as an epoch:
// a same-process turn whose turn/start carries setting overrides writes it too,
// and the cell left running across that turn boundary survived and completed
// (measured), so an epoch there would abandon a live cell.
// Only a result's HEADER counts -- the first line of its first text, which Codex
// writes before any `Output:` block -- because the block below it is the cell's
// stdout, and a script printing "Script running with cell ID 3" must not open,
// close or re-bind anything. For the same reason a yield is applied as PENDING:
// stdout that happens to say "Script completed" cannot credit a cell that, by
// its own header, has not finished.
//
// APPEND SLICES. A bound result in the appended bytes whose cell is not in the
// slice is reported through `_codexUnmatchedWaits`, so scanHistoryFiles widens
// back by its bounded reconcile window and re-parses, and the cell observation
// comes back under the same id (session is seeded; the id never depends on the
// wait) with its result end past the cursor, which selects it. The join itself
// is ordinary in-order state, so a slice that contains the cell's yield reaches
// the verdict a full read reaches -- with one bounded exception: a conflicting
// open cell for the same key that lies before the slice's start (the overlap,
// or the widened start) is invisible to it, so the slice binds where a full read
// withholds. That needs two code-mode runtimes writing one session under one ID
// sequence -- which a resume into a new process is, one after the other
// (measured, above) -- and a yield left open further back than the slice
// reaches; the slice's verdict is then the outcome reported for the cell its
// wait names (the live runtime's: the old one is gone), never the opposite, and
// both reads use the same id. A full read is itself capped at the ingest budget,
// so this is the limit of every bounded read, not one this join adds.
const CODE_MODE_YIELD_RE = /^Script running with cell ID ([A-Za-z0-9_-]{1,64})$/;
const CODE_MODE_TERMINATED_RE = /^Script terminated\b/;

function codeModeHeader(output) {
  const text = typeof output === 'string' ? output
    : (Array.isArray(output) && isObject(output[0]) && typeof output[0].text === 'string' ? output[0].text : null);
  return text === null ? null : text.replace(/\r\n/g, '\n').split('\n', 1)[0].trim();
}

function codeModeYieldId(output) {
  const match = CODE_MODE_YIELD_RE.exec(codeModeHeader(output) || '');
  return match ? match[1] : null;
}

// THE RUNTIME'S OWN "NO SUCH CELL". MEASURED 2026-10-13 on codex-cli 0.161.0: a
// wait for a cell the runtime does not hold -- after a resume into a new
// process, in a fork waiting on its parent's cell, for a cell that already
// completed -- returns, as its function_call_output, exactly
//   [{text: "Script failed\nWall time 0.0 seconds\nOutput:\n"},
//    {text: "Script error:\nexec cell N not found"}]
// Bound as an ordinary terminal result, its "Script failed" header credited the
// open cell N with a FAILURE (measured on a resumed session: that cell's command
// had been killed at shutdown, not failed). It is the runtime saying the wait
// reached no cell, so codeModeJoin closes every open cell with that key and
// applies nothing, as for a terminate, and reports nothing for a widen: there is
// no call a wider slice could find. Only this exact two-part shape counts, and
// only for the ID the wait itself named. A command's stdout cannot write it: it
// lands below "Output:" or in a text part of its own beside others. Only the
// cell's own script can, by throwing, and that was measured both ways
// (scripts/check-codex-code-mode-runtime.js, `thrown-not-found` and
// `thrown-string`): a thrown Error is written "Script error:\nError: exec cell 1
// not found" plus a stack line (the script module, line 2, column 7), which
// this shape excludes, so the cell stays failed; a thrown bare string is
// written exactly as the runtime's own answer, so a script that throws those
// words, naming the very cell it runs in, is read as stopped -- its verdict
// withheld, never credited.
const CODE_MODE_ERROR_HEAD_RE = /^Script failed\n(?:Wall time [^\n]*\n)?Output:\n?$/;
const CODE_MODE_ERROR_PREFIX = 'Script error:\n';
const CODE_MODE_MISSING_RE = /^exec cell ([A-Za-z0-9_-]{1,64}) not found$/;

// The runtime's report of a script that failed by an error ALONE, the shape the
// not-found answer above and the refusals below share: exactly two text parts,
// a "Script failed" head with nothing under Output:, and "Script error:\n" plus
// the message, which is returned (else null).
function codeModeScriptError(output) {
  if (!Array.isArray(output) || output.length !== 2) return null;
  if (!output.every((part) => isObject(part) && typeof part.text === 'string')) return null;
  const [head, error] = output.map((part) => part.text.replace(/\r\n/g, '\n'));
  if (!CODE_MODE_ERROR_HEAD_RE.test(head) || !error.startsWith(CODE_MODE_ERROR_PREFIX)) return null;
  return error.slice(CODE_MODE_ERROR_PREFIX.length);
}

function codeModeMissingCell(output) {
  const match = CODE_MODE_MISSING_RE.exec(codeModeScriptError(output) ?? '');
  return match ? match[1] : null;
}

// A NESTED COMMAND REFUSED BEFORE IT RAN IS NO EVIDENCE. MEASURED 2026-10-13 on
// codex-cli 0.161.0, Windows (scripts/check-codex-code-mode-runtime.js, the
// refusal cases; the sanitized rollouts are
// test/fixtures/codex-code-mode-refusal-sanitized.jsonl). When Codex's approval
// layer refuses a cell's nested `tools.exec_command(...)`, the nested call fails
// with exactly the message a DIRECT exec_command call returns as its whole
// output, and the script dies of it:
//   [{text: "Script failed\nWall time 0.0 seconds\nOutput:\n"},
//    {text: "Script error:\n" + message}]
// Two refusals were measured, each with a marker file proving the command never
// ran (and that a neighbouring accepted one did):
//   - `codex exec` (approval never) and an escalation request: no prompt, the
//     message "approval policy is Never; reject command — you cannot ask for
//     escalated permissions if the approval policy is Never";
//   - an app-server prompt answered `decline`, the message
//       exec_command failed: CreateProcess { message: "Rejected(\"rejected by user\")" }
//     in the cell's own result, and through a wait when the cell had yielded
//     before the decline arrived.
// The "Script failed" head made both read `failed`: a refusal counted as the
// command's failure. Auto Learn's rule is that a confirmed failure is negative
// evidence and a requested call that never ran is no evidence at all, and the
// parser already keeps it for the direct shape: the same two messages as a
// direct call's output carry no exit code and no script wording, so the call
// reads `unknown` (measured beside each cell in the same session). A refused
// cell is now read the same way: its result is applied as `unknown`, with no
// nested status, so it is withheld exactly as the declined direct call is,
// while a cell whose command RAN and exited nonzero stays `failed` (measured
// beside it). Only this exact shape and these exact messages count. A command's
// stdout cannot write it (it lands below "Output:" or in a part of its own);
// only the cell's own script can, by throwing one of these messages as a bare
// string (as `thrown-string` measured for not-found), and that reads withheld,
// never credited. A cell whose script ran another nested command first and
// printed nothing of it has no outcome for that command in its result either
// way: the only failure the result reports is the refusal's.
const CODE_MODE_REFUSALS = new Set([
  'approval policy is Never; reject command \u2014 you cannot ask for escalated permissions if the approval policy is Never',
]);
// ANY REJECTION, NOT ONLY THE USER'S WORDS (2026-10-20). 0.161.0's decline carried a fixed text,
// "rejected by user". Codex 0.162.0-alpha.17.2's guardian reviewer, which judges an escalation
// request in a thread of its own, rejects with its reason in the same place:
//   exec_command failed: CreateProcess { message: "Rejected(\"This action was rejected due to
//   unacceptable risk.\\nReason: ...\")" }
// 19 of them in one day on this box, every one in the exact two-part script-error shape above,
// each read `failed`: a refusal counted against the command's family. `Rejected(...)` is the
// approval layer's answer before any process exists, whatever the reason says, so the reason is
// matched as any text and the shape stays exact.
const CODE_MODE_REJECTED_RE = /^exec_command failed: CreateProcess \{ message: "Rejected\(\\"[\s\S]*\\"\)" \}$/;

function codeModeRefusal(message) {
  return typeof message === 'string' && (CODE_MODE_REFUSALS.has(message) || CODE_MODE_REJECTED_RE.test(message));
}

function codeModeRefused(output) {
  return codeModeRefusal(codeModeScriptError(output));
}

// A REFUSAL AFTER PRINTED RESULTS (2026-10-20). A script that ran and printed earlier
// commands before a later one was refused dies the same way, with those printed parts
// between the head and the error: "Script failed ... Output:", one part per text(...)
// call, then "Script error:\n" plus the refusal. Measured: 7 such cells in one day on the
// live-hook box (9 commands), every one read `failed` for all of its commands, the refused
// one that never ran included. The runtime's error is always the last part (a script's
// own printing is a part before it), so a refusal there is the runtime's. Returns true
// for that shape; the caller withholds the cell, and a printed result that exited nonzero
// is still a failure (execResultStatuses).
function codeModeRefusedAfterOutput(output) {
  if (!Array.isArray(output) || output.length < 3) return false;
  if (!output.every((part) => isObject(part) && typeof part.text === 'string')) return false;
  const head = output[0].text.replace(/\r\n/g, '\n');
  const last = output[output.length - 1].text.replace(/\r\n/g, '\n');
  if (!CODE_MODE_ERROR_HEAD_RE.test(head) || !last.startsWith(CODE_MODE_ERROR_PREFIX)) return false;
  return codeModeRefusal(last.slice(CODE_MODE_ERROR_PREFIX.length));
}

// `terminate` is read wide: any value other than absent or false stops the
// cell as far as this reader is concerned, because the cost of a wrong guess
// runs one way only -- crediting a stopped cell -- and never-crediting is free.
function codeModeWaitArguments(item) {
  const args = jsonObject(item.arguments) || jsonObject(item.input);
  if (!args) return null;
  const cellId = typeof args.cell_id === 'string' ? args.cell_id
    : (Number.isSafeInteger(args.cell_id) && args.cell_id >= 0 ? String(args.cell_id) : null);
  if (cellId === null || !/^[A-Za-z0-9_-]{1,64}$/.test(cellId)) return null;
  return { cellId, terminate: args.terminate !== undefined && args.terminate !== false };
}

function codeModeJoin() {
  const cells = new Map();
  const waits = new Map();
  const unresolved = [];
  const key = (scope, id) => JSON.stringify([scope, id]);
  return {
    unresolved,
    yielded(scope, cellId, callId) {
      const cellKey = key(scope, cellId);
      if (!cells.has(cellKey)) cells.set(cellKey, []);
      const entries = cells.get(cellKey);
      if (entries.some((entry) => entry.callId === callId)) return;
      const open = entries.filter((entry) => entry.open);
      const entry = { callId, open: true, ambiguous: open.length > 0, outputs: [] };
      for (const other of open) other.ambiguous = true;
      entries.push(entry);
    },
    waitCall(scope, callId, args) {
      const waitKey = key(scope, callId);
      if (!waits.has(waitKey)) waits.set(waitKey, []);
      waits.get(waitKey).push(args);
    },
    // Returns the result to apply to the cell's group, or null. A call id that
    // is not a wait in this scope is not this join's business.
    waitOutput(scope, callId, record, header, location) {
      const definitions = waits.get(key(scope, callId));
      if (!definitions) return null;
      const signatures = new Set(definitions.map((args) => JSON.stringify([args.cellId, args.terminate])));
      if (signatures.size !== 1) return null;
      const [{ cellId, terminate }] = definitions;
      const entries = cells.get(key(scope, cellId)) || [];
      const open = entries.filter((entry) => entry.open);
      // The runtime holds no cell with this ID: whatever was open under it is
      // gone, nothing is applied, and there is nothing to widen for.
      if (record.missing === cellId) { for (const entry of open) entry.open = false; return null; }
      if (!entries.length) { unresolved.push({ callId, resultEnd: location.end }); return null; }
      if (open.length !== 1 || open[0].ambiguous) return null;
      const [cell] = open;
      if (terminate || CODE_MODE_TERMINATED_RE.test(header || '')) { cell.open = false; return null; }
      const again = CODE_MODE_YIELD_RE.exec(header || '');
      if (again) {
        if (again[1] !== cellId) cell.ambiguous = true;
        else cell.outputs.push(record);
        return null;
      }
      cell.open = false;
      cell.outputs.push(record);
      return { cell, terminal: record };
    },
  };
}


function applyCodexGroupResult(group, result) {
  if (!Array.isArray(group) || group.length === 0 || !result) return;
  let effectiveResult = result;
  if (group._customExec) {
    const nested = Array.isArray(result.nestedStatuses) ? result.nestedStatuses : [];
    const runs = Array.isArray(result.execStatuses) ? result.execStatuses : [];
    let status = 'unknown';
    if (result.status === 'failed' || nested.includes('failed') || runs.includes('failed')) status = 'failed';
    else if (!result.pending && group._canAttributeSuccess && group.length === 1 &&
        nested.length === 1 && nested[0] === 'success') status = 'success';
    else if (!result.pending && !result.refused && customExecRunsSucceeded(group, runs)) status = 'success';
    effectiveResult = { ...result, status };
  } else if ((result.pending || group.length > 1) && result.status !== 'failed') {
    effectiveResult = { ...result, status: 'unknown' };
  }
  for (const observation of group) applyResult(observation, effectiveResult);
}

// Codex writes `cwd` and the session id in the head-of-file `session_meta`
// record and nowhere else, so the same few lines have to serve both the
// in-order parse and the head-only seed read below.
function applyCodexSessionState(record, state) {
  const payload = isObject(record.payload) ? record.payload : {};
  if (record.type === 'session_meta') {
    state.session = firstDefined(stringValue(payload.id), stringValue(payload.session_id), state.session);
    state.cwd = firstDefined(stringValue(payload.cwd), state.cwd);
  }
  state.session = firstDefined(stringValue(record.sessionId), stringValue(record.session_id), state.session);
  state.cwd = firstDefined(stringValue(record.cwd), state.cwd);
  return state;
}

function codexMcpName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
}

function codexMcpStatus(result) {
  if (!isObject(result)) return 'unknown';
  // Rust's MCP result distinguishes transport/rejection errors from a tool's
  // own isError. Neither the content nor function_call_output preserves this
  // distinction reliably, so no textual or missing-status fallback is valid.
  if (Object.prototype.hasOwnProperty.call(result, 'Err')) return 'failed';
  if (Object.keys(result).length !== 1 || !isObject(result.Ok)) return 'unknown';
  if (result.Ok.isError === true) return 'failed';
  return result.Ok.isError === false ? 'success' : 'unknown';
}

// A DECLINED MCP CALL IS NO EVIDENCE (2026-10-13). The user refused the call, so
// the tool never ran: it neither succeeded nor failed. Auto Learn's rule is that
// a confirmed failure is negative evidence and a requested call that never ran
// is none, which the shell readers already keep (a declined direct exec_command,
// and since 3521c46 a code-mode cell whose nested command was refused, read
// `unknown`). This reader counted every decline `failed`. MEASURED on
// codex-cli 0.161.0, Windows, by scripts/check-codex-mcp-runtime.js (cases
// `default-prompt-decline` and `neighbor-remains-prompt`, where the local server
// log proves no tools/call arrived): the McpToolCall item of a declined call is
// exactly
//   {..., status: "failed", error: {message: "user rejected MCP tool call"}}
// with no `result` key. The 0.145.0 record of one is
//   {..., result: {Err: "user rejected MCP tool call"}}
// (measured on real 0.145 app-server rollouts on 2026-09-28 and transcribed
// into test/codex-mcp-history.test.js; no 0.145 binary is on this box to
// measure again, and it is the very message 0.161.0 writes). Only these exact
// shapes are a decline: one key in `error` or in the result, that message, and
// for the item a failed status and no result. Everything else that fails stays
// `failed`: a tool that RAN and returned isError true, and an error from the
// call itself -- measured too (`exact-approved-server-error`: the server
// answered tools/call with a JSON-RPC error, and Codex wrote the same
// structure with the message "tool call error: tool call failed for
// `fixture/crash`\n\nCaused by:\n    Mcp error: -32603: ..."). A decline still
// vetoes a success recorded for the same call (parseCodexJsonl): one call that
// says both is contradictory and is withheld, as conflicting identities are.
// MCP candidates are review-only at every threshold (src/tool-learn.js,
// src/auto-learn.js: autoSafe false), so this moves counts shown in review and
// never decides a grant.
const CODEX_MCP_DECLINED = 'user rejected MCP tool call';

function codexMcpDeclinedEnd(result) {
  return isObject(result) && Object.keys(result).length === 1 && result.Err === CODEX_MCP_DECLINED;
}

function codexMcpDeclinedItem(item) {
  return item.status === 'failed' && !Object.prototype.hasOwnProperty.call(item, 'result') &&
    isObject(item.error) && Object.keys(item.error).length === 1 && item.error.message === CODEX_MCP_DECLINED;
}

// THE 0.161.0 SHAPE OF THE SAME OUTCOME. MEASURED 2026-10-13 on codex-cli
// 0.161.0 (Windows) by scripts/check-codex-mcp-runtime.js, five fresh isolated
// sessions: the rollout carries NO `mcp_tool_call_end` at all. Each outcome is an
// `event_msg/item_completed` whose `item` is
//   {type: "McpToolCall", id, server, tool, arguments, status, result: {content, isError}}
// for a call that ran, and {status: "failed", error: {message}} with no `result`
// for one the user declined ("user rejected MCP tool call"). The parser read
// only the older record, so it saw 0 of 5 real outcomes and reviewed-MCP Auto
// Learn learned nothing from 0.161.0 history -- silently, because a rollout
// with no recognised MCP record looks exactly like a session that called none.
//
// Outcomes map onto the old shape's meaning, record by record:
//   completed + isError false -> success   (old: Ok, isError false)
//   failed    + isError true  -> failed    (old: Ok, isError true)
//   failed    + error         -> failed    (old: Err)
//   the measured decline      -> unknown   (old: the measured Err; see above)
// Anything else is withheld as unknown, for the reason codexMcpStatus gives: no
// textual fallback. An `error` beside a `result` is failed, as Ok beside Err is.
// `failed` is the conservative direction: it blocks auto-safe, never grants.
function codexMcpItemStatus(item) {
  if (item.error !== undefined && item.error !== null) return 'failed';
  if (item.status === 'failed') return 'failed';
  if (isObject(item.result) && item.result.isError === true) return 'failed';
  if (item.status !== 'completed' || !isObject(item.result)) return 'unknown';
  return item.result.isError === false ? 'success' : 'unknown';
}

// One completion, in either shape, as {callId, server, tool, status}. Only a
// DIRECT event_msg record confers MCP identity: an item nested anywhere else
// (a response_item, a message's content) is ignored, as the old shape always was.
//
// ONE CALL, ONE IDENTITY, WHICHEVER SHAPE NAMED IT. The new item's `id` is the
// call id: on all five measured rollouts it equals the `call_id` of the
// namespaced function_call and of its function_call_output, which is what the
// old record's `call_id` was. So both shapes hash to the same observation id,
// and a rollout that carried both would merge them through `mcpCalls` in
// parseCodexJsonl (one observation, failure wins, a conflicting server or tool
// withholds) instead of counting the call twice. No measured rollout carries
// both -- 0.161.0 wrote none of the old records -- so the merge is defence,
// tested on a derived file rather than on a real one.
function codexMcpCompletion(record) {
  const payload = record.payload;
  if (record.type !== 'event_msg' || !isObject(payload)) return null;
  if (payload.type === 'mcp_tool_call_end') {
    const invocation = payload.invocation;
    if (!isObject(invocation)) return null;
    const declined = codexMcpDeclinedEnd(payload.result);
    return { callId: payload.call_id, server: invocation.server, tool: invocation.tool,
      status: declined ? 'unknown' : codexMcpStatus(payload.result), declined };
  }
  if (payload.type === 'item_completed' && isObject(payload.item) && payload.item.type === 'McpToolCall') {
    const item = payload.item;
    const declined = codexMcpDeclinedItem(item);
    return { callId: item.id, server: item.server, tool: item.tool,
      status: declined ? 'unknown' : codexMcpItemStatus(item), declined };
  }
  return null;
}

function codexMcpObservation(record, location, state, file) {
  const completion = codexMcpCompletion(record);
  if (!completion || !codexMcpName(completion.server) || !codexMcpName(completion.tool) ||
      typeof completion.callId !== 'string' || !completion.callId || completion.callId.length > 512) return null;
  const observation = {
    id: `codex:${stableHash('codex-mcp', state.session || file || '<text>', completion.callId)}`,
    source: 'codex', kind: 'codex-mcp', tool: 'CodexMCP', command: 'call',
    mcpServer: completion.server, mcpTool: completion.tool,
    status: completion.status, callId: completion.callId,
  };
  if (record.timestamp !== undefined) observation.timestamp = record.timestamp;
  if (state.cwd !== undefined) observation.cwd = state.cwd;
  if (state.session !== undefined) observation.session = state.session;
  defineParserOffsets(observation, location.offset, location.end);
  observation._resultOffset = location.offset;
  observation._resultEnd = location.end;
  // Transient, like the offsets: parseCodexJsonl's merge reads it, nothing persists it.
  Object.defineProperty(observation, '_codexMcpDeclined', { value: completion.declined === true });
  return observation;
}

function parseCodexJsonl(text, options = {}) {
  const observations = [];
  // A CALL JOINS ITS RESULT INSIDE ITS OWN SESSION (2026-10-13). `callGroups`
  // and `results` were keyed by the call id alone while everything else joined
  // here is scoped by session -- observation identity (identityParts,
  // createObservation), unified-exec process ids (applyCodexProcessResults),
  // code-mode cell IDs (codeModeJoin), MCP identity -- so two sessions in one
  // file reusing a call id shared ONE group: two observations withhold success
  // (applyCodexGroupResult), and either session's failure was applied to both.
  // Real call ids are unique and a real rollout holds one session (a fork head
  // names two, and every record after it is the second's, see codexHeadSeed),
  // but the five real MCP rollouts concatenated in
  // test/fixtures/codex-mcp-item-completed-sanitized.jsonl all use one call id.
  // The key is (the session in effect at the record, call id), the same scope
  // identityParts already use, so no observation id moves, and an append slice,
  // seeded with the same in-order session after the head, keys a call and its
  // result the way a full read does (test/codex-session-call-groups.test.js).
  // ACCEPTED-RECORDED 2026-10-14: a result arriving after a `session_meta` for
  // another session finds no call (`unknown`, where the id-only key read
  // `failed`). No rollout Codex writes has that shape -- meta only at the head,
  // resume appends with none, a fork is a new file; 13 box rollouts surveyed --
  // and the same test file pins the verdict and checks every sanitized rollout.
  const callGroups = new Map();
  const results = new Map();
  const mcpCalls = new Map();
  const conflictingMcpCalls = new Set();
  // MCP calls with a recorded decline (codexMcpDeclinedItem / -End): the decline
  // is no evidence itself, and it vetoes any success recorded for the same call.
  const declinedMcpCalls = new Set();
  const directProcessCalls = [];
  const processWaitCalls = [];
  const processOutputs = [];
  const cellJoin = codeModeJoin();
  const state = { session: stringValue(options.session), cwd: stringValue(options.cwd) };
  const callKey = (callId) => JSON.stringify([state.session || '', callId]);
  const file = stringValue(options.file) || stringValue(options.path);

  parseJsonlRecords(text, options, (record, location) => {
    const payload = isObject(record.payload) ? record.payload : {};
    applyCodexSessionState(record, state);

    const mcp = codexMcpObservation(record, location, state, file);
    if (mcp) {
      if (mcp._codexMcpDeclined) declinedMcpCalls.add(mcp.id);
      const previous = mcpCalls.get(mcp.id);
      if (!previous) {
        mcpCalls.set(mcp.id, mcp);
        observations.push(mcp);
      } else {
        if (previous.mcpServer !== mcp.mcpServer || previous.mcpTool !== mcp.mcpTool) {
          conflictingMcpCalls.add(mcp.id);
        }
        applyResult(previous, { status: mcp.status, offset: location.offset, end: location.end });
        if (conflictingMcpCalls.has(mcp.id)) previous.status = 'unknown';
        // One call recorded both declined and succeeded (two shapes, or a
        // repeated record, that disagree) is contradictory: withheld. A failure
        // beside a decline still wins, as any failure does.
        if (declinedMcpCalls.has(mcp.id) && previous.status === 'success') previous.status = 'unknown';
      }
    }

    for (const item of codexItems(record)) {
      if (item.type === 'function_call') {
        // A namespaced MCP tool may itself be called shell_command. Only the
        // built-in namespace can authorize interpretation as a shell call.
        if (item.namespace !== undefined && item.namespace !== 'functions') continue;
        const name = String(item.name || '');
        if (name === 'write_stdin' || name === 'functions.write_stdin') {
          const args = jsonObject(item.arguments) || jsonObject(item.input);
          const sessionId = args && codexProcessId(args.session_id);
          const callId = stringValue(firstDefined(item.call_id, item.callId, item.id));
          if (sessionId !== null && callId) processWaitCalls.push({
            scope: state.session || '', callId, sessionId,
            interactive: args.chars !== undefined && args.chars !== '',
          });
          continue;
        }
        // Code mode's continuation of a yielded cell (codeModeJoin). Not a shell
        // call: it creates no observation, it only names the cell it resumes.
        if (name === 'wait' || name === 'functions.wait') {
          const args = codeModeWaitArguments(item);
          const callId = stringValue(firstDefined(item.call_id, item.callId, item.id));
          if (args && callId) cellJoin.waitCall(state.session || '', callId, args);
          continue;
        }
        if (!CODEX_FUNCTION_SHELL_NAMES.has(name)) continue;
        const args = jsonObject(item.arguments) || jsonObject(item.input);
        const commandText = args && typeof args.command === 'string' ? args.command
          : args && typeof args.cmd === 'string' ? args.cmd : '';
        if (!commandText.trim()) continue;
        const tool = codexTool(options, args.shell);
        if (!tool) continue;
        const outerCallId = stringValue(firstDefined(item.call_id, item.callId, item.id));
        const observation = createObservation({
          source: 'codex', tool, command: commandText, callId: outerCallId,
          timestamp: firstDefined(record.timestamp, payload.timestamp, item.timestamp),
          cwd: firstDefined(stringValue(args.workdir), state.cwd), session: state.session,
          file, callOffset: location.offset, callEnd: location.end,
        });
        if (!observation) continue;
        const groupKey = callKey(outerCallId || observation.callId);
        if (!callGroups.has(groupKey)) callGroups.set(groupKey, []);
        const group = callGroups.get(groupKey);
        if (name === 'exec_command' || name === 'functions.exec_command') {
          directProcessCalls.push({ scope: state.session || '', callId: outerCallId, group, command: commandText, tool });
        }
        if (!group.some((entry) => entry.id === observation.id)) {
          group.push(observation);
          observations.push(observation);
        }
        if (results.has(groupKey)) applyCodexGroupResult(group, results.get(groupKey));
        continue;
      }

      if (item.type === 'custom_tool_call') {
        if (item.namespace !== undefined && item.namespace !== 'functions') continue;
        const name = String(item.name || '');
        if (name !== 'exec' && name !== 'functions.exec') continue;
        const input = typeof item.input === 'string'
          ? item.input
          : (typeof item.arguments === 'string' ? item.arguments : '');
        const calls = extractNestedShellCalls(input);
        const commands = calls.map((call) => call.command);
        const outerCallId = stringValue(firstDefined(item.call_id, item.callId, item.id));
        const groupKey = callKey(outerCallId || `codex-group-${stableHash(file, state.session, location.offset, input)}`);
        if (!callGroups.has(groupKey)) callGroups.set(groupKey, []);
        const group = callGroups.get(groupKey);
        group._customExec = true;
        group._canAttributeSuccess = customExecCanAttributeSuccess(input, commands);
        group._execShape = customExecRunShape(input, commands);
        calls.forEach(({ command, shell }, commandIndex) => {
          const tool = codexTool(options, shell);
          if (!tool) return;
          const observation = createObservation({
            source: 'codex', tool, command, callId: outerCallId,
            timestamp: firstDefined(record.timestamp, payload.timestamp, item.timestamp),
            cwd: state.cwd, session: state.session, file,
            callOffset: location.offset, callEnd: location.end, commandIndex,
          });
          if (!observation || group.some((entry) => entry.id === observation.id)) return;
          group.push(observation);
          observations.push(observation);
        });
        if (results.has(groupKey)) applyCodexGroupResult(group, results.get(groupKey));
        continue;
      }

      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        const outerCallId = stringValue(firstDefined(item.call_id, item.callId, item.id));
        if (!outerCallId) continue;
        const processResult = item.type === 'function_call_output' ? codexProcessResult(item.output) : null;
        if (item.type === 'function_call_output') processOutputs.push({
          scope: state.session || '', callId: outerCallId, process: processResult,
          offset: location.offset, end: location.end,
        });
        // A cell's own "Script running with cell ID N" is a yield: pending, so
        // nothing its stdout says can credit it, and the cell opens for a wait.
        const yieldId = item.type === 'custom_tool_call_output' ? codeModeYieldId(item.output) : null;
        // A nested command Codex refused before it ran (codeModeRefused): the
        // result is applied as `unknown` with no nested status, which is how the
        // same refusal as a direct call's output already reads. Only a cell's own
        // result here; a wait's is neutralised the same way for the join below.
        const refused = codeModeRefused(item.output);
        const cellRefused = refused && item.type === 'custom_tool_call_output';
        // A refusal after the script printed earlier commands' results (codeModeRefusedAfterOutput):
        // withheld as the bare refusal is, except that a printed result that exited nonzero is
        // still that command's failure.
        const refusedAfter = !cellRefused && item.type === 'custom_tool_call_output' && codeModeRefusedAfterOutput(item.output);
        const result = {
          status: processResult?.pending || cellRefused || refusedAfter ? 'unknown' : classifyCodexOutput(item), offset: location.offset, end: location.end,
          pending: yieldId !== null || pendingShellResult(item.output),
          nestedStatuses: item.type === 'custom_tool_call_output' && !cellRefused && !refusedAfter
            ? nestedShellStatuses(item.output) : [],
          execStatuses: item.type === 'custom_tool_call_output' && !cellRefused ? execResultStatuses(item.output) : [],
          refused: cellRefused || refusedAfter,
        };
        const resultKey = callKey(outerCallId);
        const previous = results.get(resultKey);
        if (previous) {
          result.status = mergeStatus(previous.status, result.status);
          result.nestedStatuses = [
            ...(Array.isArray(previous.nestedStatuses) ? previous.nestedStatuses : []),
            ...result.nestedStatuses,
          ];
          result.execStatuses = [
            ...(Array.isArray(previous.execStatuses) ? previous.execStatuses : []),
            ...result.execStatuses,
          ];
          result.refused = Boolean(previous.refused || result.refused);
        }
        results.set(resultKey, result);
        applyCodexGroupResult(callGroups.get(resultKey), result);
        if (yieldId !== null) cellJoin.yielded(state.session || '', yieldId, outerCallId);
        if (item.type === 'function_call_output') {
          // A refusal reaching a yielded cell through its wait still closes the
          // cell (it is terminal) and binds no failure: the joined result is only
          // what the cell's other parts say, and for a refused cell that is nothing.
          const waitRefusedAfter = !refused && codeModeRefusedAfterOutput(item.output);
          const bound = cellJoin.waitOutput(state.session || '', outerCallId, {
            status: refused || waitRefusedAfter ? 'unknown' : classifyCodexOutput(item),
            nestedStatuses: refused || waitRefusedAfter ? [] : nestedShellStatuses(item.output),
            execStatuses: refused ? [] : execResultStatuses(item.output),
            refused: refused || waitRefusedAfter,
            pending: pendingShellResult(item.output), offset: location.offset, end: location.end,
            missing: codeModeMissingCell(item.output),
          }, codeModeHeader(item.output), location);
          if (bound) {
            // The cell's own output and every result bound to it, as one result:
            // failure from any of them wins, and success needs exactly the one
            // nested status a directly completed cell would need.
            let status = 'unknown';
            const nestedStatuses = [];
            const execStatuses = [];
            let refusedPart = false;
            // The wait and the cell it names share a session (codeModeJoin keys
            // both by it), so the cell's call key is the current one.
            const cellKey = callKey(bound.cell.callId);
            for (const part of [results.get(cellKey), ...bound.cell.outputs]) {
              if (!part) continue;
              status = mergeStatus(status, part.status);
              nestedStatuses.push(...(Array.isArray(part.nestedStatuses) ? part.nestedStatuses : []));
              execStatuses.push(...(Array.isArray(part.execStatuses) ? part.execStatuses : []));
              refusedPart = refusedPart || Boolean(part.refused);
            }
            const joined = { status, nestedStatuses, execStatuses, refused: refusedPart, pending: bound.terminal.pending,
              offset: bound.terminal.offset, end: bound.terminal.end };
            results.set(cellKey, joined);
            const group = callGroups.get(cellKey);
            if (group) applyCodexGroupResult(group, joined);
            // The cell's call is outside this slice: ask for the bounded widen.
            else cellJoin.unresolved.push({ callId: outerCallId, resultEnd: location.end });
          }
        }
      }
    }
  });
  applyCodexProcessResults(directProcessCalls, processWaitCalls, processOutputs, observations, cellJoin.unresolved);
  return observations;
}

function arrayValue(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function inferSource(rootPath) {
  return /(^|[\\/])\.codex([\\/]|$)/i.test(rootPath) ? 'codex' : 'claude';
}

function normalizeRootEntries(options) {
  const entries = [];
  const add = (source, value) => {
    for (const entry of arrayValue(value)) {
      if (typeof entry === 'string' && entry) entries.push({ source, path: entry });
      else if (isObject(entry)) {
        const entryPath = stringValue(firstDefined(entry.path, entry.root, entry.dir));
        const entrySource = ['claude', 'codex'].includes(entry.source) ? entry.source : source;
        if (entryPath) entries.push({ source: entrySource || inferSource(entryPath), path: entryPath });
      }
    }
  };
  const roots = options.roots;
  if (isObject(roots) && !roots.path && !roots.root && !roots.dir) {
    add('claude', roots.claude);
    add('codex', roots.codex);
  } else {
    for (const entry of arrayValue(roots)) {
      if (typeof entry === 'string') add(inferSource(entry), entry);
      else add(undefined, entry);
    }
  }
  add('claude', options.claudeRoots);
  add('codex', options.codexRoots);
  return entries;
}

function findJsonlFiles(root, source, output, failures, missing) {
  // Transcript roots can contain Windows junctions or symlinked directories.
  // Walking them recursively can revisit the same directory forever and crash
  // the worker with "Maximum call stack size exceeded". Use a real-path set
  // and an iterative walk so either a cycle or extreme nesting is harmless.
  const pending = [root];
  const visitedDirectories = new Set();
  // A path that does not exist is the normal case, not a failure: a machine
  // with no Codex has no `~/.codex/sessions`, and reporting that every scan
  // would leave the error count permanently nonzero. Anything else — EACCES
  // from antivirus, a disconnected profile share, EMFILE — is a subtree we
  // were unable to look at, and used to be swallowed whole: the walk returned
  // no files, so `lastScanStats` read {files:0, observations:0, errors:0},
  // which is exactly what "nothing to do" looks like.
  // Never throws: an exception escaping the walk would take the whole scan and
  // every other root's progress with it, which is the failure mode the per-file
  // try in `scanHistoryFiles` exists to prevent.
  const note = (target, error) => {
    if (error && error.code === 'ENOENT') {
      // NOT an error, and still not nothing (2026-10-14). A CONFIGURED ROOT that
      // is not there is reported on `missing`, a list of its own, so the one
      // caller that must not read "not enumerated" as "gone" can tell this walk
      // could not look. The Codex rebuild drops a pending transcript id that a
      // clean walk no longer finds (auto-learn-manager.js, `scan`), and a
      // vanished root used to count as clean: its ids were dropped, the rebuild
      // finished without its history, and auto-safe granted past a failure that
      // was sitting in the missing folder (the v1.6.2 audit, reproduced in
      // test/codex-evidence-migration.test.js). Not a `failures` entry, because
      // everything that reads `files[]` counts it -- the error total, the
      // blind-scan guard, the Stop hook's warning -- and an absent folder on a
      // machine without Codex is none of those.
      //
      // `link: true` is a root whose own entry exists as a link to a target that
      // does not: a junction to an unplugged drive, the one way a folder is
      // absent for a while and then comes back with its files. The caller never
      // treats that as benign absence. Roots only: below the root, ENOENT is a
      // directory deleted between `readdirSync` and the `statSync` here, and a
      // deletion is exactly what the drop is for.
      if (target === root && Array.isArray(missing)) {
        let link = false;
        try { link = fs.lstatSync(target).isSymbolicLink(); } catch { /* not there at all */ }
        missing.push({ path: path.resolve(target), source, link });
      }
      return;
    }
    if (!Array.isArray(failures)) return;
    const message = (error && error.message) || String(error);
    // `scope: 'root'` distinguishes "could not enumerate this directory" from
    // "read of this file failed". Both are reported through the same channel so
    // the error count is right, but they mean opposite things to the caller
    // deciding whether the scan looked at anything: a file error proves it did,
    // a walk failure proves it could not. Without this field the two were
    // indistinguishable, and the cursor-preservation guard in
    // auto-learn-manager.js was defeated by the very case it was written for.
    failures.push({ path: path.resolve(target), source, mode: 'error', scope: 'root', error: message });
  };
  while (pending.length) {
    // A queued entry is either a bare path, which still needs identifying, or
    // { path, dir: true } for one `readdirSync` already told us is a real
    // directory. MEASURED 2026-09-22, cold, fresh interleaved processes
    // against a byte-identical control arm: skipping the stat and the
    // realpath for those is +20.76 min / +22.10 p50 of a 241 ms tick.
    const queued = pending.pop();
    const current = typeof queued === 'string' ? queued : queued.path;
    const knownDirectory = typeof queued !== 'string' && queued.dir === true;
    let stat;
    if (!knownDirectory) {
      try { stat = fs.statSync(current); } catch (error) { note(current, error); continue; }
    }
    if (stat && stat.isFile()) {
      if (isTranscriptName(current)) output.push({ source, path: path.resolve(current) });
      continue;
    }
    if (stat && !stat.isDirectory()) continue;
    let canonical;
    if (knownDirectory) {
      // The key comes from the PARENT's canonical key plus this entry's name,
      // so every key descends from a realpath'd ancestor and is spelled the
      // way realpath spells it.
      //
      // `path.resolve` was tried here first and is NOT enough. It preserves an
      // 8.3 short component -- GitHub's Windows runners hand out a %TEMP% of
      // `C:\Users\RUNNER~1\...` -- while `realpathSync.native` expands it, so
      // the same directory reached directly and through a junction got two
      // different keys, was walked twice, and its transcripts were observed
      // twice. A double count inflates the success total that gates auto-safe.
      // It passed the whole suite locally and failed only on CI, which is the
      // second time this exact short-path trap has bitten this repo.
      canonical = queued.canonical;
    } else {
      try { canonical = fs.realpathSync.native(current); } catch (error) { note(current, error); continue; }
      canonical = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    }
    if (visitedDirectories.has(canonical)) continue;
    visitedDirectories.add(canonical);
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); }
    catch (error) { note(current, error); continue; }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      // A Windows junction reports isDirectory() AND isFile() false and only
      // isSymbolicLink() true, so queuing on isDirectory() alone skipped the
      // entire subtree with no error at all -- and `isFile()` below rejects a
      // symlink to a transcript for the same reason. Queue every link and let
      // the `statSync` above, which follows links, decide what it is; the
      // realpath set is already there to stop a cycle, which is what it was
      // written for.
      // Only a genuine directory skips the stat below. A link of any kind,
      // including a Windows junction, is queued bare so `statSync` and
      // `realpathSync` still decide what it is and the cycle set still sees
      // its true identity.
      if (entry.isDirectory()) {
        const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
        pending.push({ path: child, dir: true, canonical: canonical + path.sep + name });
      }
      else if (entry.isSymbolicLink()) pending.push(child);
      else if (entry.isFile() && isTranscriptName(entry.name)) {
        output.push({ source, path: path.resolve(child) });
      }
    }
  }
}

function hashBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// `chunk` is a parameter rather than a bare constant so a test can drive the
// chunking with a small file. A 2 GiB fixture is not writable in a test suite,
// and a cap that only its own default can reach is a guard nothing can prove.
function readRange(file, start, length, chunk = READ_CHUNK_BYTES) {
  if (length <= 0) return Buffer.alloc(0);
  // A compressed transcript's decompressed bytes, already in memory
  // (COMPRESSED_SUFFIX above): the same range, without a copy, and short at the
  // end exactly where a read of a file that size would be.
  if (Buffer.isBuffer(file)) {
    return file.subarray(Math.min(start, file.length), Math.min(start + length, file.length));
  }
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      // Never hand readSync more than one chunk in a call. Passing the whole
      // remainder is what made a file over 2 GiB unreadable: the int32 length
      // wrapped negative and threw before a single byte was read.
      const want = Math.min(length - total, Math.max(1, chunk));
      const count = fs.readSync(descriptor, buffer, total, want, start + total);
      if (count === 0) break;
      total += count;
    }
    return total === length ? buffer : buffer.subarray(0, total);
  } finally {
    // A throwing `closeSync` in a `finally` REPLACES the in-flight error, and
    // the in-flight error is the only diagnostic a caller ever gets for an
    // unreadable stretch: `scanHistoryFiles`' per-file catch records
    // `error.message` into `files[].error` and nothing else survives. A close
    // failure (EBADF after an interrupted read, EIO on a disconnected share)
    // would land there instead of the EACCES or ERR_OUT_OF_RANGE that says what
    // actually went wrong, and the descriptor is already unusable either way.
    // `src/policy-lock.js:176#closeSync` and `atomicWrite` in auto-learn-manager.js wrap
    // theirs for the same reason; this was the one that did not.
    try { fs.closeSync(descriptor); } catch {}
  }
}

// A transcript name, as the scanner's walk and the history-store probe's walk
// both recognise one: `.jsonl`, or `.jsonl.zst` once Codex has compressed it.
function isTranscriptName(name) {
  const lower = String(name).toLowerCase();
  return lower.endsWith('.jsonl') || lower.endsWith(`.jsonl${COMPRESSED_SUFFIX}`);
}

function isCompressedTranscript(file) {
  return String(file).toLowerCase().endsWith(`.jsonl${COMPRESSED_SUFFIX}`);
}

// The content size a zstd frame header declares, or null where it declares
// none (the field is optional) or the bytes are not a zstd frame. RFC 8878
// section 3.1.1.1: the magic number, then a descriptor byte whose top two bits
// size the field and whose Single_Segment bit both drops the window byte and
// turns a 0 flag into a 1-byte field; a 2-byte value is stored minus 256.
//
// ONE FRAME'S size. A file of several frames declares only its first here, so
// this is a claim to check against, never a length to read to.
function zstdContentSize(file) {
  let head;
  try { head = readRange(file, 0, 18); } catch { return null; }
  if (head.length < 6 || head.readUInt32LE(0) !== 0xFD2FB528) return null;
  const descriptor = head[4];
  const single = (descriptor >> 5) & 1;
  const width = [single ? 1 : 0, 2, 4, 8][descriptor >> 6];
  if (!width) return null;
  const at = 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3];
  if (head.length < at + width) return null;
  if (width === 1) return head[at];
  if (width === 2) return head.readUInt16LE(at) + 256;
  if (width === 4) return head.readUInt32LE(at);
  const value = head.readBigUInt64LE(at);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

// Where each frame of a zstd file ends, from the frame and block headers alone
// (RFC 8878 section 3.1), or null when the bytes are not a whole number of
// complete frames. Skippable frames are stepped over.
//
// WHY THE WALK, MEASURED 2026-10-16 on Node 24.19.0: `zstdDecompressSync`
// decompresses the FIRST frame of a multi-frame file and returns it as if it
// were all of it, and given a file cut in half it returns a short buffer (0 of
// 300,000 bytes in the probe) without an error. Either would be read as a whole
// transcript, the cursor would record the short length, and every later call in
// it would be lost in silence. So the decompressor is handed one frame at a time
// and only frames this walk proves complete.
function zstdFrames(buffer) {
  const frames = [];
  let at = 0;
  while (at < buffer.length) {
    if (buffer.length - at < 8) return null;
    const magic = buffer.readUInt32LE(at);
    if ((magic & 0xFFFFFFF0) === 0x184D2A50) {
      const end = at + 8 + buffer.readUInt32LE(at + 4);
      if (end > buffer.length) return null;
      at = end;
      continue;
    }
    if (magic !== 0xFD2FB528) return null;
    const descriptor = buffer[at + 4];
    const single = (descriptor >> 5) & 1;
    let cursor = at + 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]
      + [single ? 1 : 0, 2, 4, 8][descriptor >> 6];
    for (;;) {
      if (cursor + 3 > buffer.length) return null;
      const header = buffer[cursor] | (buffer[cursor + 1] << 8) | (buffer[cursor + 2] << 16);
      const type = (header >> 1) & 3;
      if (type === 3) return null;
      // A raw or compressed block stores Block_Size bytes; an RLE block stores one.
      cursor += 3 + (type === 1 ? 1 : header >>> 3);
      if (cursor > buffer.length) return null;
      if (header & 1) break;
    }
    if ((descriptor >> 2) & 1) cursor += 4;
    if (cursor > buffer.length) return null;
    frames.push({ start: at, end: cursor });
    at = cursor;
  }
  return frames;
}

// The whole of a compressed transcript, or why it was not read: `skip` is
// 'zstd-unavailable' (the runtime has no decompressor) or 'too-large' (past
// `maxBytes` decompressed). A file that is not complete zstd throws, and the
// caller reports it as an unreadable file. `size` is the file's own: zstd's
// encoder stores a block raw whenever compressing would enlarge it, so a file
// already past the ceiling holds more than the ceiling, and it is refused
// without being read into memory.
function decompressTranscript(file, size, decompress, maxBytes) {
  if (!decompress) return { skip: 'zstd-unavailable' };
  if (size > maxBytes) return { skip: 'too-large' };
  const packed = readRange(file, 0, size);
  const frames = zstdFrames(packed);
  if (!frames) throw new Error('compressed transcript is truncated or is not zstd');
  const parts = [];
  let total = 0;
  for (const frame of frames) {
    let part;
    try {
      part = decompress(packed.subarray(frame.start, frame.end), { maxOutputLength: Math.max(1, maxBytes - total) });
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE') return { skip: 'too-large' };
      throw error;
    }
    parts.push(part);
    total += part.length;
  }
  return { bytes: parts.length === 1 ? parts[0] : Buffer.concat(parts, total), packedBytes: packed.length };
}

// What the cursor logic is told about a compressed transcript: the file's own
// mtime and identity, with its DECOMPRESSED size, because that is the space every
// offset and cursor is in.
function transcriptStat(stat, size) {
  return { size, mtimeMs: stat.mtimeMs, ino: stat.ino };
}

function fingerprintFile(file, size) {
  const headLength = Math.min(FINGERPRINT_BYTES, size);
  const tailStart = Math.max(0, size - FINGERPRINT_BYTES);
  const tailLength = size - tailStart;
  return {
    headLength,
    headHash: hashBuffer(readRange(file, 0, headLength)),
    tailStart,
    tailLength,
    tailHash: hashBuffer(readRange(file, tailStart, tailLength)),
  };
}

// On the unchanged fast path the new fingerprint is provably the prior one:
// `safeContinuation` has just re-hashed exactly these two ranges and compared
// them, and the size has not moved, so `fingerprintFile` would read the same
// 8 KB and produce the same two digests. Reusing them saves two reads and two
// hashes per unchanged file (~131 us each, and the corpus is almost entirely
// unchanged files). Guarded on the ranges being the ones this version would
// choose, so a cursor written by an older or hand-edited build is rebuilt at
// full strength rather than having its weaker ranges carried forward forever.
function continuedFingerprint(prior, size) {
  if (!isObject(prior)) return null;
  const tailStart = Math.max(0, size - FINGERPRINT_BYTES);
  if (prior.headLength !== Math.min(FINGERPRINT_BYTES, size)) return null;
  if (prior.tailStart !== tailStart || prior.tailLength !== size - tailStart) return null;
  if (!prior.headHash || !prior.tailHash) return null;
  return {
    headLength: prior.headLength, headHash: prior.headHash,
    tailStart, tailLength: prior.tailLength, tailHash: prior.tailHash,
  };
}

// Codex records the session id and `cwd` ONLY in the head-of-file
// `session_meta` line. An append slice starts at `prior.size - overlapBytes`,
// so the head is absent, both stay undefined, and the manager then drops the
// observation outright when a workspace root is configured
// (`src/auto-learn-manager.js:2618#within`, `within(root, undefined) === false`) --
// or keeps it under a SECOND identity, because `session` is part of `identityParts`
// (`src/history-adapters.js:121-123#identityParts`). Two ids for one call defeat the
// `observationHashes` dedupe and inflate `counts.success`, which is what gates auto-safe apply.
//
// So the head line is re-read, and deliberately NOT cached on the cursor: a
// cwd is a user path and no path may reach persisted state. One extra read per
// changed Codex transcript is the cheap half of that trade.
//
// It has to read FORWARD to the first newline rather than grab a fixed prefix.
// On a real 0.153.4 rollout the `session_meta` line is 22,095 bytes, because
// `payload.base_instructions.text` carries the whole ~21 KB system prompt, and
// a read that stops mid-record yields no parseable line at all --
// `parseJsonlRecords` skips unparseable lines in silence, so the failure would
// look exactly like a transcript with no session_meta. FINGERPRINT_BYTES is
// 4096, so the head read `safeContinuation` already did cannot be reused
// either. Capped, and a cap miss simply yields no seed.
//
// EVERY CONSECUTIVE HEAD `session_meta`, NOT JUST THE FIRST. MEASURED
// 2026-10-13: a FORKED rollout opens with two of them -- line 1 is the fork
// (`id` = the fork, `forked_from_id` = the parent), line 2 is the parent's own
// record -- and three of the four archived rollouts on the development box have
// that shape, a 46 KB head against 22 KB for an ordinary one. The in-order
// parse applies both, so every call after the head is filed under the PARENT;
// a first-line-only seed filed an append slice's calls under the FORK. A call
// first seen in an append slice therefore got a second identity the next time
// the file was read whole -- which archiving forces, because a moved file has a
// new path and so no cursor -- and the second identity was counted again
// toward the `counts.success` that gates auto-safe apply.
//
// So the seed is the in-order state AFTER the head: records are applied in
// order up to the first record that sets no session state, and blank or
// unparseable lines are skipped exactly as `parseJsonlRecords` skips them.
// Identity is deliberately NOT re-keyed to the thread id instead: that would
// move every observation hash already recorded and re-count the whole corpus.
//
// "SETS SESSION STATE", NOT "IS session_meta" (2026-10-14). The in-order parse
// runs applyCodexSessionState on every record, and that takes a top-level
// `sessionId`, `session_id` or `cwd` from a record of ANY type. The fork fix
// above ended the head at the first non-`session_meta` record, so such a record
// in the head -- the first line, or after a `session_meta` -- set the full
// read's session and not the seed's: the append-slice id diverged from the
// full-read id, the double count the fork fix was written to stop. The head is
// now every consecutive record applyCodexSessionState would take something from
// (any `session_meta`, which it always reads, or a record carrying one of those
// three as a non-empty string or finite number, `stringValue`'s test), each
// applied by that same function. No real rollout is known to have the shape:
// the 13 on the development box and the five sanitized fixtures carry no
// top-level session field at all. What the seed still cannot see is such a
// record AFTER the head, between it and the slice start; reaching that would
// mean reading the whole file the append exists to skip, and no Codex build
// measured here writes one.
const SEED_CHUNK_BYTES = 64 * 1024;
const SEED_MAX_BYTES = 1024 * 1024;

// 'skip' for a line the in-order parse would never hand to its callback, the
// record itself for a head record (one that sets session state), and null for
// the first record past the head.
function headRecord(line) {
  const text = line.toString('utf8').replace(/\r$/, '');
  if (!text.trim()) return 'skip';
  let record;
  try { record = JSON.parse(text); } catch { return 'skip'; }
  if (!isObject(record)) return 'skip';
  if (record.type === 'session_meta') return record;
  return ['sessionId', 'session_id', 'cwd'].some((name) => stringValue(record[name]) !== undefined) ? record : null;
}

function codexHeadSeed(file) {
  try {
    const seed = {};
    let applied = 0;
    let carry = Buffer.alloc(0);
    let total = 0;
    let ended = false;
    let eof = false;
    while (!ended && total < SEED_MAX_BYTES) {
      const chunk = readRange(file, total, Math.min(SEED_CHUNK_BYTES, SEED_MAX_BYTES - total));
      if (!chunk.length) { eof = true; break; }
      total += chunk.length;
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      for (let newline = carry.indexOf(10); newline !== -1; newline = carry.indexOf(10, start)) {
        const verdict = headRecord(carry.subarray(start, newline));
        start = newline + 1;
        if (verdict === 'skip') continue;
        if (verdict === null) { ended = true; break; }
        applyCodexSessionState(verdict, seed);
        applied += 1;
      }
      carry = ended ? Buffer.alloc(0) : carry.subarray(start);
    }
    // A last line with no newline is still a record to the in-order parse, but
    // only at end of file. At the cap it is a record cut in half, and a cut
    // record is not parsed by anyone.
    if (!ended && eof && carry.length) {
      const verdict = headRecord(carry);
      if (verdict && verdict !== 'skip') { applyCodexSessionState(verdict, seed); applied += 1; }
    }
    if (!applied) return null;
    return seed.session === undefined && seed.cwd === undefined ? null : seed;
  } catch { return null; }
}

function cursorKeyForFile(file) {
  const absolutePath = path.normalize(path.resolve(file));
  const canonicalPath = process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath;
  const digest = crypto.createHash('sha256').update(canonicalPath, 'utf8').digest('hex').slice(0, 24);
  return `path-sha256:${digest}`;
}

function priorCursorFor(cursors, absolutePath, originalPath, precomputedKey) {
  // The caller has usually just computed this exact hash for the same path.
  // It is a pure function, so reusing it is identity, and it is +5.09 min.
  const hashedKey = precomputedKey || cursorKeyForFile(absolutePath);
  if (cursors instanceof Map) {
    return cursors.get(hashedKey) || cursors.get(absolutePath) || cursors.get(originalPath);
  }
  if (!isObject(cursors)) return undefined;
  return cursors[hashedKey] || cursors[absolutePath] || cursors[originalPath];
}

function safeContinuation(file, stat, prior, source) {
  if (!isObject(prior) || !Number.isFinite(prior.size) || stat.size < prior.size) return false;
  if (prior.source && prior.source !== source) return false;
  if (prior.ino && stat.ino && String(prior.ino) !== String(stat.ino)) return false;
  if (![prior.headLength, prior.tailStart, prior.tailLength].every(Number.isFinite)) return false;
  if (!prior.headHash || !prior.tailHash) return false;
  if (prior.headLength > stat.size || prior.tailStart + prior.tailLength > stat.size) return false;
  // Size, mtime and inode all match what the cursor recorded, so the file has
  // not been written since we looked. Re-hashing two 4 KB ranges can only
  // confirm that, and doing it for every unchanged transcript on every tick is
  // half the cost of a quiet scan: MEASURED 2026-09-22, cold, one call per
  // fresh process, interleaved against a variant with this clause removed:
  //
  //   with the re-hash     330.2 / 294.4 / 298.4 ms
  //   without              144.1 / 142.2 / 152.8 ms
  //
  // WHAT THIS STOPS DETECTING, stated plainly: a file rewritten in place at
  // exactly the same size, keeping the same inode, with its mtime restored to
  // what it was. Nothing that writes these transcripts does that -- agents
  // append -- and a replaced file gets a new file id, which the inode check at
  // the top of this function already rejects. A rewrite that changes the
  // mtime, which is every ordinary one, still forces a full re-read. If a
  // future source of transcripts rewrites in place with preserved timestamps,
  // delete this clause.
  //
  // No inode leg here on purpose: the guard above has already returned false
  // for a mismatch, so a second test could never change an outcome. It was
  // written, its mutation SURVIVED, and that is how it was found.
  if (prior.size === stat.size && prior.mtimeMs === stat.mtimeMs) return true;
  try {
    return hashBuffer(readRange(file, 0, prior.headLength)) === prior.headHash &&
      hashBuffer(readRange(file, prior.tailStart, prior.tailLength)) === prior.tailHash;
  } catch {
    return false;
  }
}

// `consumedSize` is what this scan actually accounted for, which is the file
// size in every case except a capped read. A cursor has always meant "bytes
// [0, size) are accounted for" and that is exactly what is being preserved:
// recording stat.size after consuming less would convert a bounded catch-up
// into a silent skip, which is the one thing the ingest cap must not do.
function cursorForFile(file, source, stat, fingerprint, consumedSize) {
  const size = Number.isFinite(consumedSize) ? consumedSize : stat.size;
  return {
    source, size, offset: size, mtimeMs: stat.mtimeMs,
    ino: stat.ino || undefined, ...(fingerprint || fingerprintFile(file, size)),
  };
}

// The Buffer is handed on undecoded on purpose: `parseJsonlRecords` needs the
// bytes to hand out byte offsets for free, and decoding here threw them away.
function parseHistorySlice(source, buffer, options) {
  return source === 'codex' ? parseCodexJsonl(buffer, options) : parseClaudeJsonl(buffer, options);
}

// Every call id in a slice, whether or not it became an observation. The
// mirror of appendedResultIds, and the difference matters: createObservation
// returns null for a tool the learner does not track, so matching results
// against OBSERVATIONS counted a TodoWrite or Read result as a call we had
// never seen. That over-reported unmatchedResults and, worse, sent the
// reconcile widening backwards after a call that could never produce an
// observation -- up to the full reconcile bound, on every scan, forever.
// MEASURED live 2026-09-22: 96 such results in one tick, all noise.
function sliceCallIds(source, buffer) {
  const ids = new Set();
  parseJsonlRecords(buffer, {}, (record) => {
    if (source === 'codex') {
      for (const item of codexItems(record)) {
        if (item.type !== 'function_call' && item.type !== 'custom_tool_call') continue;
        const id = stringValue(firstDefined(item.call_id, item.callId, item.id));
        if (id) ids.add(id);
      }
      return;
    }
    for (const message of claudeMessageCandidates(record)) {
      if (!Array.isArray(message.content)) continue;
      walkObjectBlocks(message.content, (block) => {
        if (block.type !== 'tool_use') return;
        const id = stringValue(firstDefined(block.id, block.tool_use_id, block.callId));
        if (id) ids.add(id);
      });
    }
  });
  return ids;
}

function appendedResultIds(source, buffer) {
  const ids = new Set();
  parseJsonlRecords(buffer, {}, (record) => {
    if (source === 'codex') {
      for (const item of codexItems(record)) {
        if (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output') continue;
        const id = stringValue(firstDefined(item.call_id, item.callId, item.id));
        if (id) ids.add(id);
      }
      return;
    }
    for (const message of claudeMessageCandidates(record)) {
      if (!Array.isArray(message.content)) continue;
      walkObjectBlocks(message.content, (block) => {
        if (block.type !== 'tool_result') return;
        const id = stringValue(firstDefined(block.tool_use_id, block.toolUseId, block.call_id, block.callId));
        if (id) ids.add(id);
      });
    }
    if (record.type === 'tool_result') {
      const id = stringValue(firstDefined(record.tool_use_id, record.toolUseId, record.call_id, record.callId));
      if (id) ids.add(id);
    }
  });
  return ids;
}

// The walk's findings, one entry per transcript, sorted by path. Spelling-
// insensitive on Windows, where one file reached two ways would be read twice.
//
// A rollout Codex is compressing can be listed twice, as `X.jsonl` and
// `X.jsonl.zst`. The plain one is read and its twin is left alone until it is
// the only copy: until then it may still be being written, and the twin holds
// the same calls, which would only be read twice.
function uniqueTranscripts(found) {
  const unique = new Map();
  for (const entry of found) {
    const key = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path;
    if (!unique.has(key)) unique.set(key, entry);
  }
  for (const key of [...unique.keys()]) {
    if (isCompressedTranscript(key) && unique.has(key.slice(0, -COMPRESSED_SUFFIX.length))) unique.delete(key);
  }
  return [...unique.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// Every transcript scanHistoryFiles would read for these roots, by the same walk
// and the same twin rule, as `{ path, source }`. For src/rule-usage.js, which
// reads them one file at a time to bound its memory.
function listTranscriptFiles(options = {}) {
  const found = [];
  const failures = [], missing = [];
  for (const root of normalizeRootEntries(options)) findJsonlFiles(root.path, root.source, found, failures, missing);
  if (options.requireComplete && (failures.length || missing.length)) {
    throw new Error('Transcript inventory is incomplete: ' + (failures[0]?.error || `missing history root ${missing[0].path}`));
  }
  return uniqueTranscripts(found);
}

// Safe appends read a bounded overlap plus new bytes. Stable observation ids let
// callers upsert a call when its result arrives on the other side of a cursor.
function scanHistoryFiles(options = {}) {
  // One spelling. `|| options.priorCursors` was removed 2026-10-13: nothing ever
  // supplied it, and the manager always passes `cursors` (`{}` is truthy). The
  // `{}` stays for the scripts and tests that call this with no cursors at all.
  const priorCursors = options.cursors || {};
  const overlapBytes = Number.isFinite(options.overlapBytes)
    ? Math.max(0, Math.floor(options.overlapBytes))
    : DEFAULT_OVERLAP_BYTES;
  // 0 disables the cap, matching what every other limit in this codebase does
  // with 0. Tests set it small to exercise catch-up without a gigabyte fixture.
  const ingestBytes = Number.isFinite(options.ingestBytes)
    ? Math.max(0, Math.floor(options.ingestBytes))
    : DEFAULT_INGEST_BYTES;
  const readChunkBytes = Number.isFinite(options.readChunkBytes)
    ? Math.max(1, Math.floor(options.readChunkBytes))
    : READ_CHUNK_BYTES;
  const reconcileBytes = Number.isFinite(options.reconcileBytes)
    ? Math.max(0, Math.floor(options.reconcileBytes))
    : RECONCILE_MAX_BYTES;
  // Injectable for the same reason the chunk cap is: the branch it guards is
  // only reachable past a quarter-gigabyte without a newline, and a guard no
  // test can reach is a guard nobody has checked.
  const ingestHardMax = Number.isFinite(options.ingestHardMaxBytes)
    ? Math.max(1, Math.floor(options.ingestHardMaxBytes))
    : INGEST_HARD_MAX_BYTES;
  // Both injectable so a test can reach the two refusals: `null` is a runtime
  // without zstd (Node before v22.15.0), and a small ceiling stands in for a
  // quarter-gigabyte transcript.
  const decompress = options.zstdDecompress !== undefined ? options.zstdDecompress : ZSTD_DECOMPRESS;
  const compressedMaxBytes = Number.isFinite(options.compressedMaxBytes)
    ? Math.max(1, Math.floor(options.compressedMaxBytes))
    : COMPRESSED_MAX_BYTES;
  const found = [];
  // Reported through the same per-file error channel as a failed read, so a
  // root we could not enumerate raises the error count instead of looking like
  // an empty corpus. The manager reads this to decide whether the scan has
  // earned the right to replace the cursor map at all.
  const walkFailures = [];
  // Configured roots that do not exist (`findJsonlFiles` says why they are not
  // walk failures). Returned beside `files`, never inside it.
  const missingRoots = [];
  // Configured roots this walk listed COMPLETELY: present, and not one failure
  // anywhere under them. `files` then holds every transcript in them, so the
  // Codex history-store probe can take its first walk from this scan instead of
  // listing the same folders again (prewalkedRollouts, `options.scan`). A root
  // that failed or was missing is left out, and the probe walks it itself.
  const walkedRoots = [];
  for (const root of normalizeRootEntries(options)) {
    const failed = walkFailures.length;
    const absent = missingRoots.length;
    findJsonlFiles(root.path, root.source, found, walkFailures, missingRoots);
    if (walkFailures.length === failed && missingRoots.length === absent) {
      walkedRoots.push({ path: path.resolve(root.path), source: root.source });
    }
  }
  const observations = [];
  const cursors = {};
  const files = [...walkFailures];
  const sorted = uniqueTranscripts(found);

  for (const entry of sorted) {
    const file = entry.path;
    let stat;
    try { stat = fs.statSync(file); } catch (error) {
      files.push({ path: file, source: entry.source, mode: 'error', error: error.message });
      continue;
    }
    const cursorKey = cursorKeyForFile(file);
    const prior = priorCursorFor(priorCursors, file, entry.path, cursorKey);
    // Everything from here is inside the per-file try. It used not to be: the
    // three `readRange` calls below, and `cursorForFile` on the `unchanged`
    // fast path, all sat outside it. `readRange` throws on ENOENT for a
    // transcript deleted between the enumeration above and the read, on
    // EACCES/EPERM/EBUSY while antivirus or another process holds a Windows
    // lock, on EMFILE, and on ERR_OUT_OF_RANGE for a file past the buffer
    // limit. Any of those escaped `scanHistoryFiles`, escaped `scan()`, and
    // took `save(state)` with it, so ONE transient failure among hundreds of
    // files discarded every other file's cursor progress and the extension
    // then backed its retry off to an hour. The fast path was the easiest to
    // miss, because it looks read-only and is in fact two file reads deep.
    let safe = false;
    let mode = 'full';
    // Tracked out here so the catch can report it. A read that threw had still
    // read something, and reporting `bytesRead: 0` for a file that had just
    // pulled 118 MB off disk is how the oversized-transcript defect stayed
    // invisible in `lastScanStats` for eight days.
    let readBytes = 0;
    // What every read below reads, and the name a call's identity is computed
    // from. For a compressed transcript the first becomes its decompressed bytes
    // and the second its `.jsonl` name, so a call without a call id keeps the
    // synthetic id it had before Codex compressed the file (`createObservation`
    // hashes the name into it). Reads from memory are not counted in `bytesRead`,
    // which stays bytes off disk: for a compressed file, the file itself.
    const compressed = isCompressedTranscript(file);
    const transcript = compressed ? file.slice(0, -COMPRESSED_SUFFIX.length) : file;
    const flags = compressed ? { compressed: true } : {};
    let body = file;
    const readSlice = (from, to) => {
      const slice = readRange(body, from, to - from, readChunkBytes);
      if (!compressed) readBytes += slice.length;
      return slice;
    };
    try {
      if (compressed) {
        // UNCHANGED WITHOUT DECOMPRESSING. The header's declared size is the
        // decompressed size of a one-frame file (all nine measured), so a cursor
        // that consumed exactly that much of a file with the same mtime has read
        // it: the same test `safeContinuation` makes of a plain file, which it
        // answers before reading anything once size and mtime match, so `file` is
        // never read here. Anything else, including a file of several frames
        // whose header understates it, is decompressed and judged on its bytes.
        const declared = zstdContentSize(file);
        const declaredStat = declared === null ? null : transcriptStat(stat, declared);
        const kept = declaredStat && isObject(prior) && prior.size === declared && prior.mtimeMs === stat.mtimeMs
          && safeContinuation(file, declaredStat, prior, entry.source) ? continuedFingerprint(prior, declared) : null;
        if (kept) {
          cursors[cursorKey] = cursorForFile(file, entry.source, declaredStat, kept);
          files.push({ path: file, source: entry.source, mode: 'unchanged', size: declared, bytesRead: 0, ...flags });
          continue;
        }
        const opened = decompressTranscript(file, stat.size, decompress, compressedMaxBytes);
        if (opened.skip) {
          // Not read, and SAID, never an error: the runtime or the ceiling
          // decides it, and it is the same answer on every scan. A cursor this
          // runtime cannot check is carried forward rather than dropped, so a
          // scan that can read the file (the extension host, on a newer Node than
          // a CLI's) resumes where it was instead of starting over.
          if (prior) cursors[cursorKey] = prior;
          files.push({
            path: file, source: entry.source, mode: 'skipped', reason: opened.skip,
            ...(declared !== null ? { size: declared } : {}), bytesRead: 0, ...flags,
          });
          continue;
        }
        body = opened.bytes;
        readBytes = opened.packedBytes;
        stat = transcriptStat(stat, body.length);
      }
      safe = safeContinuation(body, stat, prior, entry.source);
      if (safe && stat.size === prior.size) {
        cursors[cursorKey] = cursorForFile(body, entry.source, stat,
          continuedFingerprint(prior, stat.size));
        files.push({ path: file, source: entry.source, mode: 'unchanged', size: stat.size, bytesRead: readBytes, ...flags });
        continue;
      }

      mode = safe && stat.size > prior.size ? 'append' : 'full';
      let start = 0;
      let buffer;
      // `partial` is deliberately NOT a third value of `mode`: the observation
      // filter below and the Codex seed both branch on 'append' vs 'full', and
      // a capped first-sight read is still a full read that happens to stop
      // early. Only the REPORTED mode says 'partial'.
      let partial = false;
      let unmatched = 0;
      // Set only where a stretch of the file holds no record boundary at all
      // and had to be stepped over. Reported, never silent.
      let unreadableFrom = -1;
      let unreadableBytes = 0;
      // Where this scan stops. The cap is what keeps one huge transcript from
      // owning a tick: the cursor records exactly what was consumed and the
      // next scan resumes there, so the file catches up over several ticks
      // instead of being re-read whole, forever, and never finishing.
      // Budgeted from the CURSOR, not from the slice start. Measuring it from
      // the slice start looked equivalent and was not: the overlap reaches back
      // up to 256 KB, so on a cap smaller than the overlap the whole budget was
      // spent re-reading bytes already accounted for, the cursor never moved,
      // and catch-up looped forever. The read therefore spans at most
      // overlap + ingestBytes, and always clears at least ingestBytes of new
      // ground.
      const capBase = safe && prior && Number.isFinite(prior.size) ? prior.size : 0;
      const capFrom = () => (ingestBytes > 0 ? Math.min(stat.size, capBase + ingestBytes) : stat.size);
      let consumedEnd = stat.size;
      if (mode === 'append') {
        const tentativeStart = Math.max(0, prior.size - overlapBytes);
        consumedEnd = capFrom();
        buffer = readSlice(tentativeStart, consumedEnd);
        start = tentativeStart;
        if (tentativeStart > 0) {
          const oldPrefixLength = Math.min(prior.size - tentativeStart, buffer.length);
          const newline = buffer.subarray(0, oldPrefixLength).indexOf(10);
          if (newline === -1) {
            mode = 'full';
            start = 0;
            consumedEnd = capFrom();
            buffer = readSlice(0, consumedEnd);
          } else {
            start = tentativeStart + newline + 1;
            buffer = buffer.subarray(newline + 1);
          }
        }
      } else {
        consumedEnd = capFrom();
        buffer = readSlice(0, consumedEnd);
      }
      // The cut has to land in ground this scan has NOT already accounted for,
      // or it makes no progress. Taking the last newline anywhere in the buffer
      // looked equivalent and was not: the overlap reaches back before the
      // cursor and is full of old newlines, so a capped window holding one
      // oversized record cut back to `prior.size` every tick, forever, and
      // could even cut BEFORE it when the previous scan had ended mid-record.
      // That is the original defect in a rarer shape, one layer down from the
      // budget base that was fixed with it.
      const newGroundFloor = Math.max(0, capBase - start);
      const lastBoundary = (buf) => {
        const at = buf.lastIndexOf(10);
        return at >= newGroundFloor ? at : -1;
      };
      if (consumedEnd < stat.size) {
        // A slice cut at the cap almost certainly ends mid-record. Widen until
        // a boundary appears, because a half-record can neither be parsed nor
        // resumed from, and stop at the hard maximum rather than sliding back
        // into the unbounded read this whole change exists to remove.
        while (lastBoundary(buffer) === -1
          && consumedEnd < stat.size
          && consumedEnd - start < ingestHardMax) {
          // Clamped to the hard maximum, not merely stopped by it. Widening by
          // four from a 64 MiB slice asks for 256 MiB in one allocation, and
          // the guard above only decides whether to widen AGAIN, so without
          // this the peak is the old slice plus a quarter-gigabyte.
          consumedEnd = Math.min(
            stat.size,
            start + ingestHardMax,
            start + Math.max((consumedEnd - start) * 4, 4096));
          buffer = readSlice(start, consumedEnd);
        }
        if (consumedEnd < stat.size) {
          const boundary = lastBoundary(buffer);
          if (boundary === -1) {
            // No record boundary anywhere in the hard maximum. This is not a
            // transient failure, so throwing would re-read the same bytes on
            // every tick forever -- which is the exact pathology the ingest cap
            // exists to remove, reached through the widening path instead of
            // the int32 one. Advance past what was examined and SAY SO: the
            // file is reported unreadable with the byte count skipped, rather
            // than dropped in silence or retried without end.
            unreadableFrom = start;
            unreadableBytes = buffer.length;
            consumedEnd = start + buffer.length;
            buffer = buffer.subarray(0, 0);
          } else {
            buffer = buffer.subarray(0, boundary + 1);
            consumedEnd = start + buffer.length;
          }
          partial = true;
        }
      }

        // Seeded only where the head is genuinely out of the slice, and only
        // for Codex, which is the only source that states the session and cwd
        // once at the top of the file. Claude repeats both on every record, so
        // Claude transcripts -- the volume -- pay nothing for this.
        // `start > 0` is the whole condition, and it already implies append:
        // `start` is only ever assigned non-zero inside the append branch, and
        // the append-to-full fallback resets it. The previous spelling paired
        // it with a mode test that no input could distinguish, under a comment
        // claiming it covered capped reads -- which begin at 0 and so were
        // never the case. Dropped rather than kept as decoration.
        const seed = entry.source === 'codex' && start > 0
          ? codexHeadSeed(body) : null;
        let parsed = parseHistorySlice(entry.source, buffer, {
          file: transcript, baseOffset: start, platform: options.platform,
          probeMatcher: options.probeMatcher,
          session: seed && seed.session, cwd: seed && seed.cwd,
        });
        if (mode === 'append') {
          const appendedStart = Math.max(0, prior.size - start);
          const resultIds = appendedResultIds(entry.source, buffer.subarray(appendedStart));
          // Seen means seen, not observed. A call present in the slice but
          // deliberately not tracked still answers "have we read this call".
          let parsedCalls = new Set(parsed.map((observation) => observation.callId).filter(Boolean));
          let seenCalls = sliceCallIds(entry.source, buffer);
          const missingResults = () => [...new Set([
            ...[...resultIds].filter((id) => !parsedCalls.has(id) && !seenCalls.has(id)),
            ...(parsed._codexUnmatchedWaits || []).filter((wait) => wait.resultEnd > prior.size)
              .map((wait) => wait.callId),
          ])];
          let missing = missingResults();
          if (missing.length) {
            // The bounded overlap did not reach the matching request. Widen
            // BACKWARDS by a bounded amount rather than re-reading the whole
            // file. The unbounded re-read that used to live here is what cost
            // 570 ms of every tick on a 2,266,973,030-byte transcript and never
            // completed, because the read it asked for could not be performed.
            const wideStart = Math.max(0, start - reconcileBytes);
            if (wideStart < start) {
              const wide = readSlice(wideStart, consumedEnd);
              // Align forward to a record boundary unless we reached the top of
              // the file, where offset 0 already is one.
              const newline = wideStart === 0 ? -1 : wide.indexOf(10);
              if (wideStart === 0 || newline !== -1) {
                start = wideStart === 0 ? 0 : wideStart + newline + 1;
                buffer = wideStart === 0 ? wide : wide.subarray(newline + 1);
                // The seed goes to the WIDENED parse too. The unbounded version
                // of this re-read started at byte 0, where the session_meta
                // line lives, so it never needed one. A bounded widen still
                // begins mid-file, and without the seed every observation this
                // reconcile exists to rescue comes back with session and cwd
                // undefined -- which a configured workspace root then drops
                // outright, and which otherwise files the call under a SECOND
                // identity, because session is part of identityParts.
                parsed = parseHistorySlice(entry.source, buffer, {
                  file: transcript, baseOffset: start, platform: options.platform,
                  probeMatcher: options.probeMatcher,
                  ...(start > 0 ? { session: seed && seed.session, cwd: seed && seed.cwd } : {}),
                });
                parsedCalls = new Set(parsed.map((observation) => observation.callId).filter(Boolean));
                seenCalls = sliceCallIds(entry.source, buffer);
                missing = missingResults();
              }
            }
            // Whatever is still unmatched is REPORTED rather than dropped in
            // silence. It is not converted into evidence either way: an
            // observation needs its call, so the family is neither credited
            // with a success nor cleared of a failure it never saw.
            unmatched = missing.length;
          }
        }
        const selected = mode === 'full'
          ? parsed
          : parsed.filter((observation) =>
            observation._callEnd > prior.size || observation._resultEnd > prior.size
          );
        observations.push(...selected);
        // The cursor records what was CONSUMED, not how big the file is. On a
        // capped read those differ, and claiming the larger number is what
        // would turn a bounded catch-up into a silent skip.
        cursors[cursorKey] = cursorForFile(body, entry.source, stat, null, consumedEnd);
        files.push({
          path: file, source: entry.source,
          mode: unreadableBytes ? 'unreadable' : (partial ? 'partial' : mode),
          size: stat.size,
          bytesRead: readBytes, observations: selected.length,
          ...(partial ? { consumedEnd } : {}),
          ...(unmatched ? { unmatchedResults: unmatched } : {}),
          ...(unreadableBytes ? { unreadableFrom, unreadableBytes } : {}),
          ...flags,
        });
    } catch (error) {
      // Carry the prior cursor forward ONLY when it still describes the file.
      // When `safe` is false the file was rewritten or truncated, so the prior
      // offset points into bytes that no longer exist, and writing it back made
      // the next scan resume from the wrong place and silently skip real
      // observations. Better to re-read a file we failed on than to claim
      // progress we did not make.
      //
      // A first-sight failure therefore still records no cursor and is re-read
      // next scan. That is deliberate: the alternative, inventing a cursor we
      // did not earn, trades a bounded I/O cost for permanent data loss. Making
      // it skip-until-changed needs a failure-tracking structure of its own, and
      // that is a design decision, not an omission. The reasoning above is the
      // whole of it; there is no backlog entry to go and read.
      if (safe && prior) cursors[cursorKey] = prior;
      files.push({
        path: file, source: entry.source, mode: 'error', size: stat.size,
        bytesRead: readBytes, error: error.message, ...flags,
      });
    }
  }
  return { observations, cursors, files, missingRoots, walkedRoots };
}

// ── Codex history-store staleness ─────────────────────────────────────────────
//
// THE READER IS CORRECT TODAY. THIS IS THE DETECTOR FOR THE DAY IT IS NOT.
//
// MEASURED ON THE DEVELOPMENT BOX 2026-09-24 against codex-cli 0.145.0: Codex
// writes the rollout JSONL files under `~/.codex/sessions` that `scanHistoryFiles`
// consumes AND maintains `~/.codex/thread_history_1.sqlite` beside them, whose
// tables are `thread_turns` (20 rows), `thread_items` (567) and
// `thread_history_projection_state` (52). That last table is literally a cursor
// INTO the rollout files — its columns are `thread_id`, `next_rollout_byte_offset`
// and `next_rollout_ordinal` — and its 52 rows matched the 52 rollout files
// exactly, with zero orphans in either direction. So sqlite is a PROJECTION of
// the rollout files, not a replacement for them, and rewriting the reader to
// read sqlite would trade a correct source for a derived one.
//
// What has no detector is the day that stops being true. A migration that moves
// the source of truth into the store leaves `~/.codex/sessions` frozen, and a
// scan of a frozen directory returns `{files: 52, observations: 0, errors: 0}` —
// indistinguishable from a quiet week. Same shape as the `blindScan` guard in
// auto-learn-manager.js, and it is here for the same reason: the numbers a
// healthy scan reports and the numbers a blind one reports are identical.
//
// THREE TIERS, AND THE RESULT SAYS WHICH ONE RAN.
//
//   exact        `node:sqlite` opened every thread-history store read-only and
//                listed the thread ids it knows about. A thread id in the store
//                with no rollout file on disk is proof the store outran the
//                directories.
//   unavailable  the runtime cannot host the sqlite probe at all. MEASURED
//                2026-10-13: VS Code 1.141.1 (Node 24.21.0) loads it; hosts
//                within the ^1.80 engine floor may not, so the `unavailable`
//                tier stays. `session_index.jsonl`, which names thread ids in
//                plain JSONL, is still compared, so `stale` stays authoritative.
//   partial      the store could not be read for a reason of the DATA: a locked
//                or corrupt database, a permission error, a table this reader
//                does not know. Falls back to the session index the same way.
//
// A partial inspection that finds nothing says `inspected: 'partial'` and names
// why. It never reports `healthy`, because it cannot: the evidence it needs was
// unavailable, and a control that can run degraded has to say so on every run.
//
// WHERE THE TRANSCRIPTS ACTUALLY LIVE. MEASURED 2026-10-13 on the development
// box: archiving a thread in Codex MOVES its rollout from
// `sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` to a flat
// `archived_sessions/rollout-<ts>-<uuid>.jsonl`, and both the history store and
// the session index go on naming it. A walk of `sessions/` alone therefore read
// four archived threads as orphans, and the dashboard said "scan degraded --
// Codex history store has moved" on every scan for good, over a store that had
// moved nothing. So the walk covers every configured root plus
// `archived_sessions/`, and `state_<n>.sqlite` -- Codex's own thread table,
// `threads(id, rollout_path, archived, ...)`, which marked exactly those four
// `archived = 1` with a `rollout_path` in the archive -- CLASSIFIES a thread
// that is still missing after the walk. It never ADDS one: a row can exist
// before its transcript does, so a thread only that table knows proves nothing.
//
// AND IN WHAT FORM. MEASURED 2026-10-16: Codex compresses an idle rollout in
// place to `.jsonl.zst` (COMPRESSED_SUFFIX near the top of this file), and every
// compressed live thread read as an orphan, every compressed archived one as a
// deleted archive, until both walks took the suffix. The state row goes on naming
// the `.jsonl`, so its `.zst` twin counts as the recorded file, and the projection
// cursor counts DECOMPRESSED bytes, so a compressed file's length is its
// decompressed one (transcriptLength).
//
// WHAT IS DIVERGENCE (a reason, so `stale`) AND WHAT IS ONLY CONTEXT (a note).
//
//   orphans          a known thread with no transcript anywhere the walk looked
//                    and no state row explaining where it went.
//   relocated        a known thread whose state row names a transcript that
//                    exists OUTSIDE the scanned folders: Codex writes where the
//                    reader does not read.
//   projectionAhead  the store's cursor into a transcript is past that file's
//                    end, so the store has read bytes the transcript no longer
//                    holds. For 13 of 13 threads on the box the cursor equalled
//                    the file size exactly (2026-10-13).
//   emptyRollouts    no transcripts anywhere beside a store that knows threads.
//
// Notes, never reasons: entries in `rollout-migrations/` (a directory no Codex
// build measured here has ever created) and rows in `rollout_migration_state`
// (the box carries one, `legacy_to_paginated_v1`, over a store whose cursors
// all match their files). A RECORDED migration is not divergence -- the four
// checks above are what decide whether one moved anything. Also notes: archived
// transcripts in a folder that is not a configured root, an archived thread
// whose transcript was deleted, and a state database that would not read.

const CODEX_THREAD_STORE = /^thread_history[^/\\]*\.sqlite$/i;
const CODEX_STATE_STORE = /^state_(\d+)\.sqlite$/i;
const THREAD_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const MIGRATION_ID = /^[\w.-]{1,96}$/;

// Spelling-insensitive on Windows, where `C:\Users\X\.codex` and
// `c:\users\x\.codex\` are one folder and counting it twice is how a root gets
// walked twice.
function dirKey(dir) {
  const resolved = path.resolve(String(dir));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// `.native` first, for the reason `findJsonlFiles` gives: it expands an 8.3
// short component the JS implementation keeps, and the same folder reached two
// ways must get one key. The JS fallback is there because a folder this cannot
// canonicalise is skipped, and a skipped folder is a false orphan for every
// thread in it.
function canonicalDir(dir) {
  let real;
  try { real = fs.realpathSync.native(dir); }
  catch {
    try { real = fs.realpathSync(dir); } catch { return null; }
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

// Every rollout in `dirs`, walked IN ORDER -- `sessions/` before the archive --
// with ONE realpath set shared across all of them, so a folder reached twice (a
// junction, a root nested inside another) is counted once. `byId` keeps every
// path a thread id was found at, because the projection check needs the file's
// size and a thread mid-move can briefly be seen in both places.
//
// `prewalked` (prewalkedRollouts below) is a root the CALLER has already listed:
// its files are taken from that list and the folder is not read again. `counted`
// is per FILE, so a listed root and a walked one nested in it cannot count one
// transcript twice; for walked roots alone it changes nothing, because the
// realpath set already visits each folder once.
function rolloutIndex(dirs, prewalked = null) {
  const ids = new Set();
  const byId = new Map();
  const perDir = [];
  let files = 0;
  const seen = new Set();
  const counted = new Set();
  const add = (full, name) => {
    if (prewalked) {
      const key = dirKey(full);
      if (counted.has(key)) return false;
      counted.add(key);
    }
    files += 1;
    const match = THREAD_ID.exec(name);
    if (!match) return true;
    const id = match[1].toLowerCase();
    ids.add(id);
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(full);
    return true;
  };
  for (const root of dirs) {
    let count = 0;
    const rootKey = dirKey(root);
    if (prewalked && prewalked.roots.has(rootKey)) {
      const prefix = rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep;
      for (const file of prewalked.files) {
        if (file.key.startsWith(prefix) && add(file.path, path.basename(file.path))) count += 1;
      }
      perDir.push({ dir: root, files: count });
      continue;
    }
    const pending = [root];
    while (pending.length) {
      const dir = pending.pop();
      const real = canonicalDir(dir);
      if (!real || seen.has(real)) continue;
      seen.add(real);
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { pending.push(full); continue; }
        if (!isTranscriptName(entry.name)) continue;
        if (add(full, entry.name)) count += 1;
      }
    }
    perDir.push({ dir: root, files: count });
  }
  return { ids, files, byId, perDir };
}

// The listing a scan just made, taken from its result (`options.scan`, what
// scanHistoryFiles returned): the Codex roots it names in `walkedRoots`, which it
// listed completely, that are also among `dirs`, and every Codex transcript in
// its `files` with the size its stat took then. ONLY `walkedRoots` makes a root
// usable. A result without it -- an injected scanner's, whose `files` are
// whatever its test made up -- hands over nothing, and neither does a root that
// failed or was missing in that walk. Null when nothing is usable, and the probe
// walks as it always did.
function prewalkedRollouts(scan, dirs) {
  if (!isObject(scan) || !Array.isArray(scan.walkedRoots) || !Array.isArray(scan.files)) return null;
  const wanted = new Set(dirs.map(dirKey));
  const roots = new Set(scan.walkedRoots
    .filter((entry) => isObject(entry) && entry.source === 'codex' && typeof entry.path === 'string' && entry.path)
    .map((entry) => dirKey(entry.path)).filter((key) => wanted.has(key)));
  if (!roots.size) return null;
  const files = [];
  const sizes = new Map();
  for (const entry of scan.files) {
    if (!isObject(entry) || entry.source !== 'codex' || entry.scope === 'root') continue;
    if (typeof entry.path !== 'string' || !entry.path) continue;
    const key = dirKey(entry.path);
    files.push({ path: entry.path, key });
    if (Number.isFinite(entry.size) && entry.size >= 0) sizes.set(key, Math.max(entry.size, sizes.get(key) ?? 0));
  }
  return { roots, files, sizes };
}

// The union of two walks of the same folders. Used only for the re-walk below,
// so a file seen in either place is seen, and a count is the larger of the two.
function mergeRolloutIndex(first, second) {
  const byId = new Map(first.byId);
  for (const [id, paths] of second.byId) byId.set(id, [...new Set([...(byId.get(id) || []), ...paths])]);
  return {
    ids: new Set([...first.ids, ...second.ids]),
    files: Math.max(first.files, second.files),
    byId,
    perDir: second.perDir.map((entry, index) => ({
      dir: entry.dir, files: Math.max(entry.files, first.perDir[index]?.files || 0),
    })),
  };
}

// The require, the open, the read-only flag and the close, shared by the three
// readers so they cannot drift apart: the two below, and src/codex-consolidation.js
// readCodexConsolidation, which reads one row of Codex's memory-pipeline `jobs`
// table. Read-only, best effort, and never allowed to throw into a scan.
//
// TWO FAILURE CLASSES, AND THEY ARE NOT THE SAME FINDING. `unavailable: true`
// means the RUNTIME cannot host this probe at all — the module is absent, or it
// is present without the constructor. That is a property of the interpreter, it
// is identical on every scan, and no action by the user can change it. Every
// other failure here — the file would not open, it holds no table this reader
// knows, a query threw — is a property of the DATA, it can change between scans,
// and it is worth a degraded verdict.
//
// The distinction is load-bearing rather than cosmetic. When it was drawn, the
// extension hosts in use did not carry `node:sqlite`, and collapsing the two made
// every one of them report a degraded scan permanently, with nothing the reader
// could do about it. VS Code 1.141.1 (Node 24.21.0) loads it; hosts within the
// ^1.80 engine floor may not, so the `unavailable` tier stays (measured
// 2026-10-13).
//
// `timeout` is SQLite's busy timeout. Codex writes these databases while it
// runs, and a read that meets a write lock with no timeout fails at once with
// SQLITE_BUSY and degrades the verdict for nothing. Node added the option in
// v24.0.0 / v22.16.0 (the node:sqlite docs' history table) and validates it
// there: on 24.19.0 a string throws ERR_INVALID_ARG_TYPE and 250 reads back from
// `PRAGMA busy_timeout`. The constructor reads its options by name and ignores a
// key it does not know (also measured on 24.19.0), so an older host simply runs
// without one.
//
// THE CONSTRUCTOR'S NAME. Node 26.11.0 renamed the class to `Database` and kept
// `DatabaseSync` as an alias under DEP0210, a DOCUMENTATION-ONLY deprecation
// (the deprecations page's history table, read 2026-10-13). Measured the same
// day with `Object.keys(require('node:sqlite'))` and a construct-and-query
// probe, run plain and with --pending-deprecation:
//   22.23.3   DatabaseSync only
//   24.19.0   DatabaseSync only
//   24.21.0   DatabaseSync only (VS Code 1.141.1's Electron 43.7.7)
//   26.11.1   Database and DatabaseSync, one class (`===`), synchronous:
//             `prepare().get()` returns a row, not a Promise, and `timeout`
//             reads back from `PRAGMA busy_timeout`.
// None of them warned about the alias, with or without the flag. So nothing
// warns today, and `Database` is preferred anyway: a documentation-only
// deprecation is the stage before a runtime one.
//
// `Database` is taken only when it is provably the class `DatabaseSync` names.
// That means the alias is absent (removed after its deprecation), identical,
// a deprecation wrapper over it (Node's `deprecate()` gives the wrapper the
// target's own `prototype`), or a getter. A getter is how Node runtime-
// deprecates a property, and calling it would emit the very warning this
// avoids, so the alias is inspected through its descriptor and never read. A
// `Database` that is some other class, such as an asynchronous API, falls
// back to `DatabaseSync`.
function sqliteDatabaseClass(sqlite) {
  if (!sqlite) return null;
  const alias = Object.getOwnPropertyDescriptor(sqlite, 'DatabaseSync');
  const named = sqlite.Database;
  if (typeof named === 'function' && (!alias || typeof alias.get === 'function'
    || alias.value === named || (typeof alias.value === 'function' && alias.value.prototype === named.prototype))) {
    return named;
  }
  return typeof sqlite.DatabaseSync === 'function' ? sqlite.DatabaseSync : null;
}

// THE EXPERIMENTAL WARNING. On a Node where `node:sqlite` loads without a flag
// but is still experimental, the first require prints
//   (node:PID) ExperimentalWarning: SQLite is an experimental feature and might change at any time
// plus a "--trace-warnings" hint to stderr. Measured 2026-10-13 on 22.23.3,
// the newest 22.x and what CI's `node: 22` leg installs: `wildcard-perms
// --learn scan` printed both lines on the user's terminal over a clean scan
// (exit 0), because the history-store check is what first loads the module.
// 24.19.0, 24.21.0 and 26.11.1 print nothing (the docs mark the module a
// release candidate from 24.15.0 and 25.7.0). It never reaches a Codex user
// through the Stop hook, since Codex reads a hook's stderr only on exit 2.
//
// Silenced narrowly: only that warning (type and message both checked), and
// only for the duration of this one synchronous require. Node emits it from
// lib/sqlite.js through the public `process.emitWarning` (the same probe saw
// it arrive there), and records the feature as warned either way, so it is
// not re-emitted later. Every other warning passes through untouched, and the
// original function is put back even when the require throws.
const SQLITE_EXPERIMENTAL = /^SQLite is an experimental feature\b/;
function requireSqliteQuietly() {
  const emitWarning = process.emitWarning;
  process.emitWarning = function quietSqliteWarning(warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    const name = typeof warning === 'string' ? type : (warning?.name || type);
    const message = typeof warning === 'string' ? warning : warning?.message;
    if (name === 'ExperimentalWarning' && SQLITE_EXPERIMENTAL.test(String(message))) return undefined;
    return emitWarning.call(this, warning, ...rest);
  };
  try { return require('node:sqlite'); }
  finally { process.emitWarning = emitWarning; }
}

function withReadOnlyDatabase(file, read) {
  let sqlite;
  try { sqlite = requireSqliteQuietly(); }
  catch {
    return { ok: false, unavailable: true, reason: 'node:sqlite is unavailable on this Node runtime' };
  }
  const Database = sqliteDatabaseClass(sqlite);
  if (!Database) {
    return { ok: false, unavailable: true, reason: 'node:sqlite exposes neither Database nor DatabaseSync' };
  }
  let db = null;
  try {
    db = new Database(file, { readOnly: true, timeout: 250 });
    const tables = new Set(db.prepare(
      "select name from sqlite_master where type='table'",
    ).all().map((row) => String(row.name)));
    const columns = (table) => new Set(db.prepare(`pragma table_info("${table}")`).all()
      .map((row) => String(row.name)));
    return read(db, tables, columns);
  } catch (error) {
    return { ok: false, reason: `${path.basename(file)}: ${String(error?.message || error)}` };
  } finally {
    try { db?.close(); } catch { /* a close failure cannot change the verdict */ }
  }
}

// `offsets` is the projection's cursor into each rollout. Read only where the
// column exists, because a store this reader does not fully know must still
// supply its thread ids rather than fail the whole comparison on a column.
//
// THE PROJECTION TABLE ALONE WHEN IT EXISTS (2026-10-14). This read runs on
// every scan and every Codex Stop, and it used to take `select distinct
// thread_id` over `thread_items` and `thread_turns` as well: a walk of every
// index entry, because the id is only the leading column of a key with one row
// per item. MEASURED on a synthetic home with Codex 0.161.0's schema (2,000
// threads, 1,000,000 items, a 736 MB store; median of 7, Node 24.19.0):
//   distinct thread_items 124 ms   distinct thread_turns 6 ms
//   thread_history_projection_state 0.6 ms (one row per thread, its PRIMARY KEY)
// and the same three id sets: on the development box all three tables hold the
// same 13 ids, and on 0.145.0 (2026-09-24) the projection's 52 rows matched the
// 52 rollouts exactly. The projection writes the items, so a thread cannot have
// items without its row except inside the projection's own write. One query
// now reads ids and offsets together. The other two tables are read only when
// the projection table is absent, or has no `thread_id`, as a store this reader
// does not know may.
//
// The loose-index-scan CTE (`min(thread_id)` stepped by `thread_id > ?`), 22 ms
// on the same store, was not taken for that fallback: it is fast only through
// an index led by `thread_id`, and on a store without one each of its
// one-per-thread steps scans the table. DISTINCT is the bounded one.
function readThreadStoreIds(storePath) {
  return withReadOnlyDatabase(storePath, (db, tables, columns) => {
    const ids = new Set();
    const offsets = new Map();
    const projection = tables.has('thread_history_projection_state')
      ? columns('thread_history_projection_state') : new Set();
    if (projection.has('thread_id')) {
      const withOffset = projection.has('next_rollout_byte_offset');
      for (const row of db.prepare(`select thread_id as id${withOffset ? ', next_rollout_byte_offset as offset' : ''} `
        + 'from thread_history_projection_state').all()) {
        if (!row.id) continue;
        const id = String(row.id).toLowerCase();
        ids.add(id);
        const offset = Number(row.offset);
        if (withOffset && Number.isFinite(offset)) offsets.set(id, offset);
      }
      return { ok: true, ids, offsets };
    }
    let read = 0;
    for (const table of ['thread_items', 'thread_turns']) {
      if (!tables.has(table)) continue;
      for (const row of db.prepare(`select distinct thread_id as id from "${table}"`).all()) {
        if (row.id) ids.add(String(row.id).toLowerCase());
      }
      read += 1;
    }
    if (!read) return { ok: false, reason: `${path.basename(storePath)} holds no known thread-history table` };
    return { ok: true, ids, offsets };
  });
}

// Codex's own thread table, from the HIGHEST-numbered `state_<n>.sqlite` (the
// number is a schema generation; the box has `state_5`). Columns are checked
// rather than assumed, because a missing optional column must cost its one
// classification and not the read.
//
// `has_user_event` is deliberately NOT read. It looked like the way to tell a
// thread that has no transcript YET from one that lost it, and MEASURED
// 2026-10-13 it is 0 on all 13 rows on the box, including every thread that has
// a transcript full of user turns. Classifying by it would turn every real
// orphan into a note.
//
// `rollout_migration_state.migration_id` is a Codex-chosen name that ends up in
// a persisted note, so it is held to a plain identifier and capped.
function readCodexThreadState(statePath) {
  return withReadOnlyDatabase(statePath, (db, tables, columns) => {
    const threads = new Map();
    const migrations = [];
    let read = 0;
    if (tables.has('threads')) {
      const have = columns('threads');
      if (have.has('id') && have.has('rollout_path')) {
        const archived = have.has('archived');
        for (const row of db.prepare(
          `select id, rollout_path${archived ? ', archived' : ''} from threads`,
        ).all()) {
          if (!row.id) continue;
          threads.set(String(row.id).toLowerCase(), {
            rolloutPath: typeof row.rollout_path === 'string' && row.rollout_path ? row.rollout_path : null,
            archived: archived ? Number(row.archived) === 1 : null,
          });
        }
        read += 1;
      }
    }
    if (tables.has('rollout_migration_state') && columns('rollout_migration_state').has('migration_id')) {
      for (const row of db.prepare('select migration_id as id from rollout_migration_state').all()) {
        const id = typeof row.id === 'string' ? row.id : '';
        if (MIGRATION_ID.test(id) && !migrations.includes(id) && migrations.length < 8) migrations.push(id);
      }
      read += 1;
    }
    if (!read) return { ok: false, reason: `${path.basename(statePath)} holds no threads table this reader knows` };
    return { ok: true, threads, migrations };
  });
}

// `rollout_path` is written by Codex as an absolute path, and on Windows some
// rows carry the `\\?\` extended-length prefix and some do not (both seen in one
// table on 2026-10-13). `fs` accepts either; a containment check does not, so
// the prefix is dropped before one.
function plainPath(value) {
  const text = String(value);
  if (process.platform !== 'win32') return text;
  if (/^\\\\\?\\UNC\\/i.test(text)) return `\\\\${text.slice(8)}`;
  return /^\\\\\?\\/.test(text) ? text.slice(4) : text;
}

function insideAny(file, dirs) {
  const key = dirKey(file);
  return dirs.some((dir) => {
    const relative = path.relative(dirKey(dir), key);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative);
  });
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

// How long a transcript is, for the projection check: a plain file's size, and
// a compressed one's DECOMPRESSED length, which is what Codex's cursor counts
// (equal for 9 of 9 on 2026-10-16; against the file's own size all nine would
// have read as a store ahead of its transcript). The declared size answers
// without decompressing whenever it already reaches `atLeast`; only a header
// that falls short is checked by decompressing, because it declares one frame
// and a file of several would otherwise read as ahead. A length that cannot be
// learned is -1, and an unknown is never reported as divergence. Throws where
// the file is gone, which the caller already treats as moved since the walk.
function transcriptLength(file, atLeast, decompress) {
  const size = fs.statSync(file).size;
  if (!isCompressedTranscript(file)) return size;
  const declared = zstdContentSize(file);
  if (declared !== null && declared >= atLeast) return declared;
  const opened = decompressTranscript(file, size, decompress, COMPRESSED_MAX_BYTES);
  if (!opened.skip) return opened.bytes.length;
  // Past the ceiling is still a length: at least the ceiling.
  return opened.skip === 'too-large' && atLeast <= COMPRESSED_MAX_BYTES ? atLeast : -1;
}

// `malformed` used to be counted here and returned, and no caller in the repo
// or the tests ever read it. It is gone rather than wired: a line of this file
// with no id field is not evidence of anything a reader could act on, and the
// only honest use for the number -- downgrading the verdict -- would fire on
// every ordinary session index that carries a non-thread record.
function sessionIndexIds(indexPath) {
  let text;
  // The CODE, not the message: an fs message carries the full path, and this
  // reason is persisted in a note, where only directory and file NAMES may go.
  try { text = fs.readFileSync(indexPath, 'utf8'); }
  catch (error) { return error?.code === 'ENOENT' ? { ok: true, ids: new Set() } : { ok: false, reason: String(error?.code || 'error') }; }
  const ids = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      const id = stringValue(firstDefined(record?.id, record?.thread_id, record?.threadId));
      if (id) ids.add(id.toLowerCase());
    } catch { /* a line this reader cannot parse contributes no id, and that is all */ }
  }
  return { ok: true, ids };
}

// Every key the main return carries, built fresh on every call. This used to be
// one shared constant spread into each early return, and a spread copies the
// REFERENCE to an array: a caller that pushed onto one result's `orphans` pushed
// onto every later short-circuit's. `rolloutFiles`, `rolloutThreads` and
// `storeThreads` are asserted by test/codex-history-store; the rest is the shape
// the manager sums and the dashboard draws.
function emptyStoreState() {
  return {
    rolloutFiles: 0, rolloutThreads: 0, storeThreads: 0, archivedFiles: 0,
    orphans: [], orphanCount: 0, relocated: [], projectionAhead: [], migrations: [],
    findings: { orphans: 0, relocated: 0, projectionAhead: 0, emptyRollouts: 0 },
  };
}

// Directory NAMES, never paths. Every reason and note this function writes is
// persisted in the Auto Learn state file and drawn in the panel, and a full path
// is a user path.
function dirNames(dirs) {
  return [...new Set(dirs.map((dir) => `${path.basename(path.resolve(dir))}/`))].join(', ');
}

function codexHistoryStoreState(options = {}) {
  const home = options.home ? String(options.home) : null;
  const codexHome = options.codexHome ? String(options.codexHome)
    : home ? path.join(home, '.codex') : null;
  // `sessionsDirs` is what the manager passes -- every configured root under one
  // Codex home -- and `sessionsDir` is the one-root spelling older callers use.
  // With neither, the default is the pair Codex itself writes to. `scan`, also
  // from the manager, is the result of the scan it just ran (prewalkedRollouts).
  const listed = Array.isArray(options.sessionsDirs)
    ? options.sessionsDirs.filter((dir) => typeof dir === 'string' && dir) : [];
  const scannedDirs = listed.length ? listed
    : options.sessionsDir ? [String(options.sessionsDir)]
      : codexHome ? [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')] : [];
  // As scanHistoryFiles takes it: `null` is a runtime without zstd.
  const decompress = options.zstdDecompress !== undefined ? options.zstdDecompress : ZSTD_DECOMPRESS;
  const reasons = [];
  const notes = [];
  if (!codexHome || !scannedDirs.length) {
    return {
      present: false, stale: false, inspected: 'skipped', reasons: [],
      notes: ['No Codex home was supplied, so no history-store check ran.'],
      ...emptyStoreState(),
    };
  }
  // The archive is always ACCOUNTED FOR, scanned or not: a thread whose
  // transcript sits there is not an orphan even when nothing reads it, and a
  // note says so. `sessions/` is deliberately NOT added the same way. A caller
  // that names its roots has said which ones are live, and quietly walking a
  // folder it left out would vouch for transcripts the reader never sees.
  const archiveDir = path.join(codexHome, 'archived_sessions');
  const accountedDirs = [];
  const accountedKeys = new Set();
  for (const dir of [...scannedDirs, archiveDir]) {
    const key = dirKey(dir);
    if (accountedKeys.has(key)) continue;
    accountedKeys.add(key);
    accountedDirs.push(dir);
  }
  const archiveScanned = scannedDirs.some((dir) => dirKey(dir) === dirKey(archiveDir));

  let entries = [];
  try { entries = fs.readdirSync(codexHome, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        present: false, stale: false, inspected: 'exact', reasons: [],
        notes: ['No ~/.codex directory, so Codex history is not in use on this machine.'],
        ...emptyStoreState(),
      };
    }
    return {
      present: false, stale: false, inspected: 'partial',
      reasons: [],
      notes: [`The Codex home could not be listed (${error?.code || 'error'}), so staleness is unknown.`],
      ...emptyStoreState(),
    };
  }

  const storeFiles = entries
    .filter((entry) => entry.isFile() && CODEX_THREAD_STORE.test(entry.name))
    .map((entry) => path.join(codexHome, entry.name))
    .sort();
  const stateFile = entries
    .filter((entry) => entry.isFile() && CODEX_STATE_STORE.test(entry.name))
    .map((entry) => ({ name: entry.name, generation: Number(CODEX_STATE_STORE.exec(entry.name)[1]) }))
    .sort((a, b) => b.generation - a.generation)
    .map((entry) => path.join(codexHome, entry.name))[0] || null;
  let migrationEntries = 0;
  try {
    migrationEntries = fs.readdirSync(path.join(codexHome, 'rollout-migrations')).length;
  } catch { migrationEntries = 0; }

  // THE FIRST WALK MAY BE THE CALLER'S (2026-10-14). The manager probes right
  // after its own scan listed the same folders, and `options.scan` hands that
  // listing over (scanHistoryFiles `walkedRoots` + `files`): a root in it is not
  // read again, and a root not in it (the archive when it is not configured, a
  // root the scan failed on) is walked here as before. MEASURED on the synthetic
  // 2,000-rollout home in readThreadStoreIds's note: this walk was ~65 ms of the
  // probe. The listing is OLDER than a walk here would be, and that is safe: a
  // thread the store names and the listing lacks sends the probe to the re-walk
  // below, which always reads the disk. The listing also counts what the reader
  // actually reads (it follows a junction this walk does not), which is the set
  // "no rollout file the reader consumes" is about.
  const prewalked = prewalkedRollouts(options.scan, accountedDirs);
  let rollouts = rolloutIndex(accountedDirs, prewalked);
  const known = new Set();
  // The projection's cursor into each rollout, the LARGEST any store records,
  // because a second store file that lags the first is not evidence of a
  // transcript losing bytes.
  const offsets = new Map();
  // Starts exact and is DOWNGRADED by anything that could not be read. With no
  // store file present there is nothing to diverge from, and that is a real
  // exact answer rather than an absent one.
  //
  // THREE DOWNGRADES, NOT TWO, ordered worst-last so a later one cannot be
  // undone by an earlier one:
  //
  //   exact        the comparison ran against everything it wanted to read.
  //   unavailable  the runtime cannot host the sqlite probe, so the store half
  //                never ran and never will on this interpreter. Not a fault,
  //                not actionable, and NOT trouble -- see `scanTrouble` in
  //                vscode-extension/extension.js. The session-index half still
  //                ran, so orphans and an emptied rollout directory are still
  //                detected and `stale` is still authoritative.
  //   partial      it tried and failed on the DATA: the file would not open, it
  //                holds no table this reader knows, or a query threw. That can
  //                change between scans and is worth a degraded verdict.
  //
  // Collapsing `unavailable` into `partial` is the defect this ordering exists
  // to stop: it made every extension host without `node:sqlite` report a
  // permanently degraded scan. VS Code 1.141.1 (Node 24.21.0) loads it; hosts
  // within the ^1.80 engine floor may not, so the `unavailable` tier stays
  // (measured 2026-10-13).
  //
  // The thread-STATE database below never moves this. It only classifies, so
  // failing to read it costs a classification, not the comparison.
  let inspected = 'exact';
  const downgrade = (next) => {
    const RANK = { exact: 0, unavailable: 1, partial: 2 };
    if (RANK[next] > RANK[inspected]) inspected = next;
  };
  for (const store of storeFiles) {
    const result = readThreadStoreIds(store);
    if (!result.ok) {
      downgrade(result.unavailable ? 'unavailable' : 'partial');
      notes.push(`The thread-history store could not be read (${result.reason}), so the exact ` +
        'rollout-versus-store comparison did not run.');
      continue;
    }
    for (const id of result.ids) known.add(id);
    for (const [id, offset] of result.offsets) {
      offsets.set(id, Math.max(offset, offsets.has(id) ? offsets.get(id) : offset));
    }
  }

  const index = sessionIndexIds(path.join(codexHome, 'session_index.jsonl'));
  if (!index.ok) {
    downgrade('partial');
    notes.push(`session_index.jsonl could not be read (${index.reason}).`);
  } else {
    for (const id of index.ids) known.add(id);
  }

  // A thread can move between the walk and the reads above -- archived, or
  // unarchived back into `sessions/` -- or be created after the walk and named
  // by a store before the reads. Each shape is an orphan for exactly one scan,
  // and one scan is all it takes to put "scan degraded" on the row. One re-walk
  // closes the window: anything it finds was never missing.
  if ([...known].some((id) => !rollouts.ids.has(id))) {
    rollouts = mergeRolloutIndex(rollouts, rolloutIndex(accountedDirs));
  }

  let threadState = null;
  if (stateFile) {
    const state = readCodexThreadState(stateFile);
    if (state.ok) threadState = state;
    else {
      notes.push(`Codex's thread-state database could not be read (${state.reason}), so a missing ` +
        'transcript could not be told apart from a moved or archived one.');
    }
  }

  // CLASSIFY, NEVER ADD. Only a thread the history store or session index
  // already knows, and the walk did not find, is looked up here.
  const orphanIds = [];
  const relocatedIds = [];
  const archivedGone = [];
  for (const id of [...known].sort()) {
    if (rollouts.ids.has(id)) continue;
    const row = threadState ? threadState.threads.get(id) : null;
    const recorded = row && row.rolloutPath ? path.resolve(codexHome, plainPath(row.rolloutPath)) : null;
    // The `.zst` beside the recorded path counts as it: the row keeps naming the
    // `.jsonl` after Codex compresses it (COMPRESSED_SUFFIX).
    if (recorded && (isFile(recorded) || isFile(recorded + COMPRESSED_SUFFIX))) {
      // Inside a folder the walk covered, it IS accounted for -- the walk just
      // could not recognise it by name. Outside, Codex is writing where the
      // reader does not read, which is the whole failure this detector names.
      if (!insideAny(recorded, accountedDirs)) relocatedIds.push(id);
    } else if (row && row.archived === true) {
      archivedGone.push(id);
    } else {
      orphanIds.push(id);
    }
  }

  // Sizes are taken AFTER the store was read, on purpose. A transcript only
  // grows while Codex writes it, so a cursor read earlier can only be at or
  // behind a size read later; strictly past it means bytes the store consumed
  // are gone from the file. A stat that fails is skipped rather than guessed.
  //
  // A SIZE THE CALLER TOOK BEFORE IS A FLOOR, NOT AN ANSWER (2026-10-14). Used AS
  // the size it would break the rule above: a transcript that grew between the
  // caller's stat and the store read would put the cursor past the old size, a
  // false "ahead". As a floor it is sound: the size now is at least that, so a
  // cursor at or below it cannot be ahead, and only a cursor past it is stat'ed
  // here, after the read, as before. On the measured box every cursor equals its
  // file's size, so no transcript is stat'ed twice; these stats were ~110 ms of
  // the synthetic 2,000-rollout probe. The one thing the floor can miss is a
  // transcript that SHRANK in the moment between the two, and the next scan,
  // whose own stat sees the smaller size, reports it.
  const aheadIds = [];
  for (const [id, offset] of offsets) {
    const files = rollouts.byId.get(id);
    if (!files) continue;
    if (prewalked && files.some((file) => (prewalked.sizes.get(dirKey(file)) ?? -1) >= offset)) continue;
    let size = -1;
    for (const file of files) {
      try { size = Math.max(size, transcriptLength(file, offset, decompress)); } catch { /* moved or gone since the walk */ }
    }
    if (size >= 0 && offset > size) aheadIds.push(id);
  }
  aheadIds.sort();

  const archivedFiles = rollouts.perDir
    .filter((entry) => dirKey(entry.dir) === dirKey(archiveDir))
    .reduce((total, entry) => total + entry.files, 0);
  const looked = dirNames(accountedDirs);
  if (orphanIds.length) {
    reasons.push(`${orphanIds.length} Codex thread(s) exist in the history store or session index ` +
      `with no rollout file in ${looked}. The reader consumes rollout files only, so ` +
      'those threads are invisible to it.');
  }
  if (relocatedIds.length) {
    reasons.push(`${relocatedIds.length} Codex thread(s) have a transcript where Codex's thread-state ` +
      `database says it lives, outside the folders this reader scans (${dirNames(scannedDirs)}). ` +
      'Codex is writing where the reader does not read.');
  }
  if (aheadIds.length) {
    reasons.push(`${aheadIds.length} Codex thread(s) have a history-store cursor ahead of the end of ` +
      'their rollout file: the store has read bytes the transcript no longer holds.');
  }
  const emptyRollouts = storeFiles.length > 0 && rollouts.files === 0 && known.size > 0;
  if (emptyRollouts) {
    reasons.push(`The rollout folders (${looked}) hold no transcripts while the history store knows of ` +
      `${known.size} thread(s). The reader would report a clean scan of an empty directory.`);
  }

  if (archivedGone.length) {
    notes.push(`${archivedGone.length} archived Codex thread(s) have no transcript left on disk. Codex's ` +
      'thread-state database marks them archived, so this reads as a deleted archive, not divergence.');
  }
  if (!archiveScanned && archivedFiles > 0) {
    notes.push(`${archivedFiles} archived transcript(s) are not read because archived_sessions is not ` +
      'a configured history root.');
  }
  // Was a REASON until 2026-10-13, on the theory that a migration is the
  // mechanism that would move the source of truth. Recording one is not moving
  // anything: the four checks above are what see a move, and they run whether
  // or not one was recorded.
  if (migrationEntries > 0) {
    notes.push(`${migrationEntries} entr${migrationEntries === 1 ? 'y' : 'ies'} in rollout-migrations/: ` +
      'Codex has recorded a rollout migration. That alone is not divergence; the transcript checks decide.');
  }
  if (threadState && threadState.migrations.length) {
    notes.push(`Codex has recorded rollout migration(s) (${threadState.migrations.join(', ')}); ` +
      'that alone is not divergence.');
  }

  if (inspected === 'partial' && !reasons.length) {
    notes.push('No divergence was found, but the check ran degraded: treat this as unknown, not healthy.');
  }
  // Deliberately a different sentence, and deliberately not the word "degraded".
  // The rollout-versus-index comparison DID run; only the sqlite cross-check was
  // out of reach, and saying "treat this as unknown" over a check that answered
  // is the false alarm this state was added to retire.
  if (inspected === 'unavailable' && !reasons.length) {
    notes.push('The sqlite thread-history cross-check cannot run on this Node runtime, so it was '
      + 'skipped. The rollout-versus-session-index comparison ran and found no divergence.');
  }
  return {
    present: storeFiles.length > 0 || rollouts.files > 0,
    stale: reasons.length > 0,
    inspected,
    reasons,
    notes,
    rolloutFiles: rollouts.files,
    rolloutThreads: rollouts.ids.size,
    storeThreads: known.size,
    archivedFiles,
    orphans: orphanIds.slice(0, 20),
    orphanCount: orphanIds.length,
    relocated: relocatedIds.slice(0, 20),
    projectionAhead: aheadIds.slice(0, 20),
    migrations: threadState ? threadState.migrations.slice() : [],
    findings: {
      orphans: orphanIds.length, relocated: relocatedIds.length,
      projectionAhead: aheadIds.length, emptyRollouts: emptyRollouts ? 1 : 0,
    },
  };
}

module.exports = {
  parseClaudeJsonl,
  parseCodexJsonl,
  extractNestedShellCommands,
  cursorKeyForFile,
  scanHistoryFiles,
  listTranscriptFiles,
  codexHistoryStoreState,
  // The shared read-only SQLite door, for src/codex-consolidation.js.
  withReadOnlyDatabase,
  // Exported for the guard that pins it below the int32 ceiling readSync
  // enforces. Nothing in production reads it from here.
  READ_CHUNK_BYTES,
};
