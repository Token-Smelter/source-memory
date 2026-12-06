import assert from 'node:assert/strict';
import test from 'node:test';
import { flatToken, searchFlat } from '../src/shared-flat-search.mjs';

const config = { scopes: { read: ['A','a'], write: [] } };
const gen = '0'.repeat(64);
const mock = changes => {
  const calls = [];
  return { calls, transaction(mode, fn) {
    assert.equal(mode, 'read');
    return fn({ run(statement, params) {
      calls.push({ statement, params });
      return { records: [{ toObject: () => ({ id: 'fixture', covered: true, stamps: [gen], stampCount: 1, hits: [], ...changes }) }] };
    } });
  } };
};
test('shared scope set is authorized before DB access, encoded without analyzer collisions', async () => {
  const store = mock({});
  for (const scopes of [[], ['A/**'], ['A', 'no'], Array(65).fill('A')]) await assert.rejects(searchFlat(config, store, scopes, { query: 'text' }));
  assert.equal(store.calls.length, 0);
  assert.notEqual(flatToken('A'), flatToken('a'));
  assert.notEqual(flatToken('a-b'), flatToken('a_b'));
  const reply = await searchFlat(config, store, ['A','a'], { query: 'quartz*', limit: 2 });
  assert.equal(reply.generation, gen);
  assert.equal(store.calls.length, 1);
  assert.equal(store.calls[0].params.query, 'text:("quartz") AND flat_token:(s41 OR s61)^0');
});
test('invalid or missing generation and incomplete scope coverage cannot publish ready-empty', async () => {
  for (const changes of [{ covered: false }, { stamps: [], stampCount: 0 }, { stamps: ['invalid'] }, { stampCount: 2 }]) {
    const r = await searchFlat(config, mock(changes), ['A'], { query: '(((' });
    assert.equal(r.status, 'unavailable'); assert.deepEqual(r.hits, []);
  }
});
