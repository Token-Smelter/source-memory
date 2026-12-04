#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Memory } from '../src/memory.mjs';
import { markStage, MemoryError, requireThat } from '../src/core.mjs';
import { warm } from '../src/warm.mjs';
import { warmDb } from '../src/warm-db.mjs';
import { isPoolRequest, serializePoolReply } from '../src/envelope.mjs';
import { createStreamSink } from '../src/phase-diagnostic.mjs';

const HELP = `source-memory <init|ingest|enrich|index|recall|show|list|search|status|warm> [--config FILE] --scope SCOPE [--input FILE]

--config defaults to $SOURCE_MEMORY_CONFIG.
--scope 'S/**' names the subtree under path scope S for recall, list, status and init; every other command takes one exact scope.
--scope repeated 2-4 times names a set of exact scopes for recall, list and show (bundle, units, following).

JSON input is read from --input or stdin for ingest/enrich/recall/show.
index and list accept optional --input only; they never read stdin.
search requires --input with {"query","limit"} and one exact flat scope; it never reads stdin.
index takes {"limit":256}; list takes {"kind","status","source","conversation_id","limit","max_bytes","cursor","relations","digests"};
status takes optional {"capabilities":true}; init/warm need no input. recall, show and list accept "digests":true.
recall accepts --diagnostic-phases v1: bounded start/end phase markers and one footer line on stderr; stdout is unchanged.
warm sends one fixed embedding request and never touches the database.
warm --db v1 instead runs the read-only recall query paths once against Neo4j, makes no model call, and reports ready or unavailable.
Source is copied by the caller, never transcribed by a model or discovered from host paths.
Use a local configuration with neo4j and explicit scopes.read/scopes.write allowlists.
Embeddings/reranking are optional loopback services; their availability is reported.
See README.md and examples/ for complete schemas. No deletion or live integration command.
`;

async function readBounded(stream, max = 4_000_000) {
  const parts = [];
  let size = 0;
  for await (const part of stream) {
    const buffer = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += buffer.length;
    requireThat(size <= max, 'input_too_large');
    parts.push(buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

async function fileJson(path, max) {
  const { createReadStream } = await import('node:fs');
  return JSON.parse(await readBounded(createReadStream(path), max));
}

// Write commands whose failure replies carry `stage`, the write provenance qualified in QUALIFICATION.md.
const STAGED_COMMANDS = ['ingest', 'enrich'];

export function failureReply(command, error) {
  // Database/model responses may contain connection details or user content.
  const code = error instanceof MemoryError ? error.code
    : error instanceof SyntaxError ? 'invalid_json'
      : ['ENOENT', 'EACCES'].includes(error?.code) ? 'input_file_unavailable' : 'operation_failed';
  if (!STAGED_COMMANDS.includes(command)) return { ok: false, error: code };
  return { ok: false, error: code, stage: ['before_write', 'rolled_back'].includes(error?.stage) ? error.stage : 'unknown' };
}

// The outcome is decided before close; a close failure must not turn a committed write into a reported failure.
const closeQuietly = memory => memory.close().catch(() => {});

// `io` lets tests supply a store and capture the streams; the CLI passes nothing.
export async function main(argv = process.argv.slice(2), io = {}) {
  const { store, stdout = process.stdout, stderr = process.stderr } = io;
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    stdout.write(HELP);
    return;
  }
  const [command, ...rest] = argv;
  const options = {};
  let config;
  let input = {};
  try {
    requireThat(['init', 'ingest', 'enrich', 'index', 'recall', 'show', 'list', 'search', 'status', 'warm'].includes(command), 'unknown_command');
    const scopes = [];
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] === '--help' || rest[i] === '-h') {
        stdout.write(HELP);
        return;
      }
      requireThat(['--config', '--scope', '--input', '--diagnostic-phases', '--db'].includes(rest[i]) && rest[i + 1]
        && (rest[i] === '--scope' || !options[rest[i]]), 'invalid_arguments');
      if (rest[i] === '--scope') scopes.push(rest[i + 1]);
      options[rest[i]] = rest[i + 1];
    }
    // A repeated --scope names a set of exact scopes, which recall, list and show (bundle, units, following) read.
    if (scopes.length > 1) options['--scope'] = scopes;
    requireThat(options['--diagnostic-phases'] === undefined || (command === 'recall' && options['--diagnostic-phases'] === 'v1'), 'invalid_arguments');
    const configPath = options['--config'] ?? process.env.SOURCE_MEMORY_CONFIG;
    requireThat(configPath && options['--scope'], 'config_and_scope_required');
    requireThat(options['--db'] === undefined || (command === 'warm' && options['--db'] === 'v1'), 'invalid_arguments');
    requireThat(command !== 'search' || options['--input'], 'invalid_arguments');
    config = await fileJson(configPath, 64000);
    if (options['--input']) input = await fileJson(options['--input'], command === 'search' ? 4096 : 4_000_000);
    else if (['ingest', 'enrich', 'recall', 'show'].includes(command)) input = JSON.parse(await readBounded(process.stdin));
    if (command === 'search') requireThat(input && typeof input === 'object' && !Array.isArray(input)
      && Object.keys(input).every(key => key === 'query' || key === 'limit'), 'invalid_input');
  } catch (error) { throw markStage(error, 'before_write'); }
  if (command === 'warm' && options['--db']) {
    const memory = new Memory(config, store);
    try {
      stdout.write(`${JSON.stringify({ ok: true, ...await warmDb(config, options['--scope'], memory.store) })}\n`);
    } finally { await closeQuietly(memory); }
    return;
  }
  if (command === 'warm') {
    stdout.write(`${JSON.stringify({ ok: true, ...await warm(config, options['--scope']) })}\n`);
    return;
  }
  let memory;
  try { memory = new Memory(config, store); } catch (error) { throw markStage(error, 'before_write'); }
  const phases = options['--diagnostic-phases'] ? createStreamSink(stderr) : null;
  try {
    const result = command === 'search' ? await memory.searchFlatChunks(options['--scope'], input)
      : await memory[command](options['--scope'], input, ...(phases ? [{ phases }] : []));
    const reply = { ok: true, ...result };
    stdout.write(command === 'recall' && isPoolRequest(input) ? serializePoolReply(reply, input.max_chars ?? 24000)
      : `${JSON.stringify(reply)}\n`);
  } finally {
    phases?.finish();
    await closeQuietly(memory);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${JSON.stringify(failureReply(process.argv[2], error))}\n`);
    process.exitCode = 1;
  });
}
