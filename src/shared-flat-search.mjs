import { randomUUID } from 'node:crypto';
import neo4j from 'neo4j-driver';
import { authorize, digest, integer, lexicalQuery, RECORD_CONTRACT, requireThat, text } from './core.mjs';

const INDEX = 'sm_shared_flat_chunk_v1';
const validScope = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
// Alphanumeric single analyzer token, injective even for case-sensitive project names.
export const flatToken = scope => `s${Buffer.from(scope, 'utf8').toString('hex')}`;

// Explicit preparation only. Operator must quiesce writers for this scope and
// keep incompatible writers fenced after admission. One bounded page per call.
export async function prepareFlat(config, store, scope, batch) {
  requireThat(validScope(scope), 'scope_denied');
  authorize(config, scope, 'write');
  const size = integer(batch, 256, 1, 1024);
  const ticket = randomUUID();
  // Commit revocation before any fallible DDL/schema probe. Also invalidate a prior preparer's ticket.
  await store.transaction('write', tx => tx.run('MATCH (m:SMFlatSearchScopeV1 {scope:$scope}) SET m.ready=false, m.ticket=$ticket', { scope, ticket }));
  await store.transaction('write', tx => tx.run('CREATE CONSTRAINT sm_shared_flat_scope_v1 IF NOT EXISTS FOR (m:SMFlatSearchScopeV1) REQUIRE m.scope IS UNIQUE'));
  await store.transaction('write', tx => tx.run('MERGE (m:SMFlatSearchScopeV1 {scope:$scope}) SET m.enrolled=true,m.ready=false,m.ticket=$ticket', { scope, ticket }));
  await store.transaction('write', tx => tx.run(`CREATE FULLTEXT INDEX ${INDEX} IF NOT EXISTS FOR (c:SMSharedFlatChunkV1) ON EACH [c.text,c.flat_token] OPTIONS {indexConfig:{\`fulltext.analyzer\`:'standard-no-stop-words',\`fulltext.eventually_consistent\`:false}}`));
  const meta = await store.transaction('read', tx => tx.run('SHOW FULLTEXT INDEXES YIELD name,state,entityType,labelsOrTypes,properties,options WHERE name=$name RETURN state,entityType,labelsOrTypes,properties,options', { name: INDEX }));
  const spec = meta.records[0]?.toObject();
  if (spec?.entityType !== 'NODE' || spec.labelsOrTypes?.join() !== 'SMSharedFlatChunkV1' || spec.properties.join() !== 'text,flat_token' || spec.options.indexConfig['fulltext.eventually_consistent'] !== false || spec.options.indexConfig['fulltext.analyzer'] !== 'standard-no-stop-words') return { status: 'unavailable' };
  if (spec.state !== 'ONLINE') return { status: spec.state === 'POPULATING' ? 'pending' : 'unavailable' };
  return store.transaction('write', async tx => {
    await tx.run('MATCH (m:SMFlatSearchScopeV1 {scope:$scope}) SET m.write_lock=true REMOVE m.write_lock', { scope });
    const guard = await tx.run(`MATCH (m:SMFlatSearchScopeV1 {scope:$scope,ticket:$ticket})
      MATCH (s:SMSearchGeneration {slot:1}) RETURN s.generation AS generation LIMIT 2`, { scope, ticket });
    const generation = guard.records.length === 1 ? guard.records[0].get('generation') : null;
    if (typeof generation !== 'string' || !/^[a-f0-9]{64}$/.test(generation)) return { status: 'unavailable' };
    const token = flatToken(scope);
    const missing = 'NOT c:SMSharedFlatChunkV1 OR coalesce(c.flat_token <> $token,true)';
    await tx.run(`MATCH (c:SMChunk {scope:$scope}) WHERE ${missing} WITH c LIMIT ${size} SET c:SMSharedFlatChunkV1, c.flat_token=$token`, { scope, token });
    const result = await tx.run(`MATCH (m:SMFlatSearchScopeV1 {scope:$scope}) SET m.generation=$generation, m.ready=NOT EXISTS { MATCH (c:SMChunk {scope:$scope}) WHERE ${missing} } RETURN m.ready AS ready`, { scope, token, generation });
    return { status: result.records[0].get('ready') ? 'ready' : 'pending' };
  });
}

export async function searchFlat(config, store, scopes, input) {
  requireThat(Array.isArray(scopes) && scopes.length >= 1 && scopes.length <= 64 && scopes.every(validScope), 'scope_denied');
  const selected = [...new Set(scopes)];
  for (const scope of selected) authorize(config, scope);
  const terms = lexicalQuery(text(input?.query, 256));
  const limit = integer(input?.limit, 10, 1, 40);
  const query = terms ? `text:(${terms}) AND flat_token:(${selected.map(flatToken).join(' OR ')})^0` : 'flat_token:never';
  const empty = (backend_digest = null, generation = null) => ({ status: 'unavailable', backend_digest, generation, hits: [] });
  try {
    const row = await store.transaction('read', async tx => {
      const result = await tx.run(`CALL db.info() YIELD id
        CALL { MATCH (s:SMSearchGeneration {slot:1}) WITH s LIMIT 2 RETURN collect(s.generation) AS stamps, count(*) AS stampCount }
        WITH id, stamps, stampCount, all(scope IN $scopes WHERE EXISTS { MATCH (m:SMFlatSearchScopeV1 {scope:scope,ready:true}) WHERE m.generation=stamps[0] }) AS covered
        CALL { WITH covered WITH covered WHERE covered
          CALL db.index.fulltext.queryNodes($index,$query,{limit:$cap}) YIELD node,score
          WHERE node.scope IN $scopes AND node:SMChunk AND $hasTerms
          MATCH (t:SMTurn {scope:node.scope})-[:SM_HAS_CHUNK]->(node)
          WHERE t.uid=node.turn_uid AND NOT EXISTS { MATCH (other:SMTurn)-[:SM_HAS_CHUNK]->(node) WHERE other<>t }
            AND all(v IN [node.uid,t.uid,t.source,t.conversation_id] WHERE v IS :: STRING NOT NULL AND size(trim(v))>0)
          WITH node,t,score ORDER BY score DESC,node.uid,t.uid LIMIT $cap
          RETURN collect({scope:node.scope,source:t.source,conversation_id:t.conversation_id,turn_id:t.uid,chunk_id:node.uid,score:score,snippet:left(node.text,240)}) AS hits }
        RETURN id, stamps, stampCount, covered, hits`, { scopes: selected, index: INDEX, query, cap: neo4j.int(limit), hasTerms: Boolean(terms) });
      return result.records.length === 1 ? result.records[0].toObject() : null;
    });
    if (!row || typeof row.id !== 'string' || !row.id) return empty();
    const backend = digest(['neo4j', row.id, RECORD_CONTRACT]);
    if (row.stampCount !== 1 || typeof row.stamps[0] !== 'string' || !/^[a-f0-9]{64}$/.test(row.stamps[0])) return empty(backend);
    if (!row.covered) return empty(backend, row.stamps[0]);
    return { status: 'ready', backend_digest: backend, generation: row.stamps[0], hits: row.hits };
  } catch { return empty(); }
}
