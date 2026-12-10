import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(
  readFileSync(path.join(root, 'skill/manifest.json'), 'utf8'),
);
const baseSource = readFileSync(
  path.join(root, 'skill/runtime/managed-codex-window.js'),
  'utf8',
);
const featureSource = readFileSync(
  path.join(root, 'skill/runtime/codex-plus.js'),
  'utf8',
).replaceAll('"__CODEX_PLUS_VERSION__"', JSON.stringify(manifest.version));
const pinSource = readFileSync(
  path.join(root, 'skill/runtime/pin-project-board.js'),
  'utf8',
);
const projectOrderSource = readFileSync(
  path.join(root, 'skill/runtime/project-order.js'),
  'utf8',
);
const relaySource = readFileSync(
  path.join(root, 'skill/runtime/supervisor-relay.js'),
  'utf8',
);
const supervisorBootstrapSource = readFileSync(
  path.join(root, 'skill/runtime/supervisor-bootstrap.js'),
  'utf8',
);
const bundle = readFileSync(
  path.join(root, 'skill', manifest.runtime),
  'utf8',
);

test('Skill bundle contains the full managed window and Codex Plus runtime', () => {
  assert.equal(bundle.includes('__CODEX_PLUS_VERSION__'), false);
  assert.equal(bundle.includes('__smartShadowManagedWindow'), true);
  assert.equal(bundle.includes('__codexPlusSkill'), true);
  assert.equal(bundle.includes('__codexPlusProjectOrder'), true);
  assert.equal(bundle.includes('__codexPlusSupervisorRelay'), true);
  assert.equal(bundle.includes('__codexPlusPinProjectBoard'), true);
  assert.equal(bundle.includes('__codexPlusSupervisorBootstrap'), true);
  assert.equal(bundle.includes(`const VERSION = "${manifest.version}"`), true);
  assert.equal(
    bundle.includes(
      `${baseSource};\n${featureSource.trimStart()}`,
    ),
    true,
  );
  assert.ok(
    bundle.indexOf('__smartShadowManagedWindow') <
      bundle.indexOf('__codexPlusSkill'),
  );
  assert.ok(
    bundle.indexOf(projectOrderSource.trimStart()) <
      bundle.indexOf(relaySource.trimStart()),
  );
  assert.ok(
    bundle.indexOf(relaySource.trimStart()) <
      bundle.indexOf(pinSource.trimStart()),
  );
  assert.ok(
    bundle.indexOf(pinSource.trimStart()) <
      bundle.indexOf(supervisorBootstrapSource.trimStart()),
  );
  assert.equal(bundle.includes(relaySource.trimStart()), true);
  assert.equal(bundle.includes(pinSource.trimStart()), true);
  assert.equal(bundle.includes(supervisorBootstrapSource.trimStart()), true);
});
