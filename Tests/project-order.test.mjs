import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import test from 'node:test';

const root = new URL('../skill/', import.meta.url);
const bundle = readFileSync(new URL('runtime/codex-plus.bundle.js', root), 'utf8');

test('sidebar leaves task and project ordering to Codex', () => {
  assert.equal(existsSync(new URL('runtime/project-order.js', root)), false);
  assert.doesNotMatch(bundle, /roleSort|applyRoleSort|reorderNodes|codexPlusProjectOrder\s*=|主管优先排序/u);
  // Only restore the original order of previously marked rows on upgrade.
  const writes = bundle.split('\n').filter(line => /\.style\.order\s*=/u.test(line));
  assert.deepEqual(writes.map(line => line.trim()), [
    'row.style.order = row.dataset.smartShadowOriginalOrder;',
  ]);
});
