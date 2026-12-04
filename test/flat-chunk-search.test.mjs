import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/memory.mjs';
import { Memory } from '../src/memory.mjs';
import { Neo4jStore } from '../src/store.mjs';
import { digest, RECORD_CONTRACT } from '../src/core.mjs';

const storeIdentity = { system: 'neo4j', database_id: 'fixture-db', database: 'neo4j' };
const backendDigest = digest(['neo4j', 'fixture-db', RECORD_CONTRACT]);
const ready = rows => ({ readiness: { status: 'ready' }, storeIdentity, rows });

const scope = 'fixture';
const config = { scopes: { read: [scope], write: [] } };
const row = (conversation_id, chunk_id, source = 'fixture-source') => ({ source, conversation_id, chunk_id,
  turn_id: 'turn-a', score: 1, text: `${'before '.repeat(50)}Quartz ${'after '.repeat(60)}`,
  body: '{"occurred_at":"2026-01-01T00:00:00.000Z"}' });

test('exact flat read authorization precedes storage access', async () => {
  const memory = new Memory(config, { flatChunkCandidates() { assert.fail('must not read'); } });
  for (const denied of ['other', 'fixture/**', 'fixture/child', [scope]]) {
    await assert.rejects(memory.searchFlatChunks(denied, { query: 'quartz' }), { code: 'scope_denied' });
  }
  for (const input of [{ query: '' }, { query: 'a'.repeat(257) }, { query: 'a', limit: 21 }, { query: 'a', per_conversation: 2 }]) {
    await assert.rejects(memory.searchFlatChunks(scope, input), { code: 'invalid_input' });
  }
});

async function cliFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'search-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = join(dir, 'config.json'), input = join(dir, 'query.json');
  await writeFile(cfg, JSON.stringify({ scopes: { read: ['fixture', '-h'], write: [] } }));
  return async (target, query, store) => {
    await writeFile(input, JSON.stringify({ query }));
    let output = '';
    await main(['search', '--scope', target, '--config', cfg, '--input', input], { store, stdout: { write: s => { output += s; } } });
    return JSON.parse(output);
  };
}

test('zero-token CLI queries observe database identity and readiness without issuing FTS', async t => {
  const run = await cliFixture(t);
  for (const [query, state, status, reason] of [['(((', 'ONLINE', 'ready', null], ['"', 'POPULATING', 'pending', 'index_populating'], ['!?', null, 'unavailable', 'index_missing']]) {
    const statements = [];
    const store = Object.assign(Object.create(Neo4jStore.prototype), { close: async () => {}, transaction(mode, fn) {
      assert.equal(mode, 'read');
      return fn({ async run(q) {
        statements.push(q.split(' ')[0]);
        if (q.startsWith('CALL db.info')) return { records: [{ get: k => k === 'id' ? 'fixture-db' : 'neo4j' }] };
        if (q.startsWith('SHOW FULLTEXT')) return { records: state ? [{ get: () => state }] : [] };
        assert.fail('empty FTS query');
      } });
    } });
    assert.deepEqual(await run(scope, query, store), { ok: true, scope, status, reason, backend_digest: backendDigest, bounded: false, hits: [] });
    assert.deepEqual(statements, ['CALL', 'SHOW']);
  }
});

test('help in option position displays usage; help-shaped scope values require authorization', async t => {
  let help = '';
  await main(['search', '--help'], { stdout: { write: s => { help += s; } } });
  assert.match(help, /source-memory </);
  const run = await cliFixture(t);
  let reads = 0;
  const store = { close: async () => {}, flatChunkCandidates: async () => { reads++; return ready([]); } };
  await assert.rejects(run('--help', 'quartz', store), { code: 'scope_denied' });
  assert.equal(reads, 0);
  assert.equal((await run('-h', 'quartz', store)).scope, '-h');
  assert.equal(reads, 1);
});

test('one capped literal search with deduplication, provenance and bounded snippets', async () => {
  const calls = [];
  const memory = new Memory(config, {
    flatChunkCandidates(...args) { calls.push(args); return ready([row('a', 'a'), row('a', 'b'), row('a', 'c', 'other-source'), row('b', 'd')]); },
  });
  const result = await memory.searchFlatChunks(scope, { query: 'Quartz*', limit: 2, per_conversation: 1 });
  assert.deepEqual(calls, [[scope, '"Quartz"', 8]]);
  assert.equal(result.backend_digest, backendDigest);
  assert.equal(result.status, 'ready');
  assert.equal(result.bounded, true);
  assert.deepEqual(result.hits.map(hit => [hit.source, hit.conversation_id, hit.chunk_id]), [['fixture-source', 'a', 'a'], ['other-source', 'a', 'c']]);
  for (const hit of result.hits) {
    assert.ok(hit.snippet.length <= 240 && hit.snippet.includes('Quartz'));
    assert.equal(hit.occurred_at, '2026-01-01T00:00:00.000Z');
  }
});

test('readiness and candidate saturation are not empty complete success', async () => {
  for (const [state, status, reason] of [[{ status: 'pending' }, 'pending', 'index_populating'],
    [{ status: 'unavailable', reason: 'chunk_index_missing' }, 'unavailable', 'index_missing'],
    [{ status: 'ready' }, 'unavailable', 'search_failed']]) {
    const memory = new Memory(config, { flatChunkCandidates() {
      if (reason === 'search_failed') throw new Error('not returned');
      return { readiness: state, storeIdentity, rows: [] };
    } });
    assert.deepEqual(await memory.searchFlatChunks(scope, { query: 'quartz' }), { scope, status, reason,
      backend_digest: reason === 'search_failed' ? null : backendDigest, bounded: false, hits: [] });
  }
  const memory = new Memory(config, { flatChunkCandidates: () => ready(Array(8).fill(row('a', 'a'))) });
  const result = await memory.searchFlatChunks(scope, { query: 'quartz', limit: 2 });
  assert.equal(result.bounded, true);
  assert.equal(result.hits.length, 1);
});

test('identity, readiness and capped FTS share one READ transaction even with zero hits', async t => {
  let transactions = 0;
  const statements = [];
  const store = new Neo4jStore({ uri: 'bolt://127.0.0.1:1', auth: 'none' });
  t.after(() => store.close());
  store.transaction = (mode, fn) => {
    transactions++;
    assert.equal(mode, 'read');
    return fn({ run(query, params) {
      statements.push(query.split(' ', 2).join(' '));
      if (query.startsWith('CALL db.info()')) return { records: [{ get: key => key === 'id' ? 'fixture-db' : 'neo4j' }] };
      if (query.startsWith('SHOW FULLTEXT')) return { records: [{ get: () => 'ONLINE' }] };
      assert.match(query, /queryNodes\(\$index,\$query,\{limit:\$limit\}\)/);
      assert.match(query, /WHERE node.scope=\$scope/);
      assert.match(query, /turn:SMTurn \{scope:\$scope\}/);
      assert.equal(params.scope, scope);
      assert.equal(params.limit.toNumber(), 20);
      return { records: [] };
    } });
  };
  assert.deepEqual(await store.flatChunkCandidates(scope, '"literal"', 20), ready([]));
  assert.deepEqual(statements, ['CALL db.info()', 'SHOW FULLTEXT', 'CALL db.index.fulltext.queryNodes($index,$query,{limit:$limit})']);
  assert.equal(transactions, 1);
});
