// Unit tests for scripts/guards/action-type-declarative.mjs; the guard itself runs against the real
// repository in CI (`quality`) and `pnpm ci:guards`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GUARDED, check, violations } from './action-type-declarative.mjs';

const tokens = (text) => violations('x.ts', text).map((v) => v.token);

test('violations: an import, a property read, a registry read and SQL naming actionTypes', () => {
  assert.deepEqual(tokens(`import type { ActionTypeDefinition } from '@nexttime/shared';`), [
    'ActionTypeDefinition',
  ]);
  assert.deepEqual(tokens('const a = definition.actionTypes?.[0]?.autoApprovable;'), [
    'actionTypes',
  ]);
  assert.deepEqual(tokens('const t = await registry.getType(client, ws, p, name);'), ['getType']);
  assert.deepEqual(tokens('const v = await loadOntologyVersion(client, ws, id, 1);'), [
    'loadOntologyVersion',
  ]);
  assert.deepEqual(tokens('function walk(d: OntologyDefinition) {}'), ['OntologyDefinition']);
  assert.equal(tokens(`q("select definition->'actionTypes' from ontology_versions");`).length, 1);
  assert.equal(tokens("q(`select ${x} from t where d ? 'actionTypes'`);").length, 1);
  assert.equal(tokens('const r = ACTION_TYPE_FIELD_RULES;').length, 1);
});

test('violations: a comment may say it, and `transactionType` is another word', () => {
  assert.deepEqual(tokens('// an ActionType is declarative\n/** actionTypes */\nconst a = 1;'), []);
  assert.deepEqual(
    tokens(`const transactionType = 'x'; const actionKind = 'transactionType';`),
    [],
  );
});

test('check: the guarded code is clean today, and a path that is gone is a problem', () => {
  const real = check();
  assert.deepEqual(real.problems, []);
  assert.ok(real.files > GUARDED.length);
  assert.match(check(['packages/kernel/src/no-such-dir']).problems[0], /not there/);
});
