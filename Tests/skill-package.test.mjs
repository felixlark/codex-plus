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
const projectOrderSource = readFileSync(
  path.join(root, 'skill/runtime/project-order.js'),
  'utf8',
);
const appServerAdapterSource = readFileSync(
  path.join(root, 'skill/runtime/app-server-adapter.js'),
  'utf8',
);
const pinSource = readFileSync(
  path.join(root, 'skill/runtime/pin-project-board.js'),
  'utf8',
);
const relaySource = readFileSync(
  path.join(root, 'skill/runtime/supervisor-relay.js'),
  'utf8',
);
const projectPersistenceSource = readFileSync(
  path.join(root, 'skill/runtime/project-persistence.js'),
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
  assert.equal(bundle.includes('__codexPlusAppServerAdapter'), true);
  assert.equal(bundle.includes('__codexPlusSupervisorRelay'), true);
  assert.equal(bundle.includes('__codexPlusPinProjectBoard'), true);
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
      bundle.indexOf(appServerAdapterSource.trimStart()),
  );
  assert.ok(
    bundle.indexOf(appServerAdapterSource.trimStart()) <
      bundle.indexOf(relaySource.trimStart()),
  );
  assert.ok(
    bundle.indexOf(relaySource.trimStart()) <
      bundle.indexOf(pinSource.trimStart()),
  );
  assert.ok(
    bundle.indexOf(pinSource.trimStart()) <
      bundle.indexOf(projectPersistenceSource.trimStart()),
  );
  assert.equal(bundle.includes(pinSource.trimStart()), true);
  assert.equal(bundle.includes(projectOrderSource.trimStart()), true);
  assert.equal(bundle.includes(appServerAdapterSource.trimStart()), true);
  assert.equal(bundle.includes(relaySource.trimStart()), true);
  assert.equal(bundle.includes(projectPersistenceSource.trimStart()), true);
});

test('Skill bundle ships no project bootstrap or retired delivery methods', () => {
  for (const marker of [
    '__codexPlusSupervisorBootstrap = ',
    'smart-shadow.project-supervisor-bootstrap',
    'codex-plus.supervisor-bootstrap',
  ]) {
    assert.equal(bundle.includes(marker), false, marker);
  }
  assert.equal(bundle.includes('automation_update'), false);
  assert.doesNotMatch(bundle, /\bthread\/start(?!ed)/u);
  assert.doesNotMatch(bundle, /\bturn\/start\b/u);
  assert.doesNotMatch(bundle, /\bthread\/queue\/add\b/u);
  assert.doesNotMatch(bundle, /\bthread\/resume\b/u);
});

test('Skill bundle replaces the snake with circular role badges', () => {
  assert.doesNotMatch(bundle, /贪吃蛇|codex-plus-snake|__codexPlusSkillGame/u);
  assert.doesNotMatch(bundle, /data-codex-plus-entry="snake"/u);
  assert.match(
    bundle,
    /data-codex-plus-window-role-badge="true"[\s\S]*border-radius:\s*999px/u,
  );
  assert.match(
    bundle,
    /"secretary-office":\s*\{label:\s*"秘书办公室",\s*glyph:\s*"秘"\}/u,
  );
  assert.match(
    bundle,
    /"supervisor-specialist":\s*\{label:\s*"主管与专员",\s*glyph:\s*"管"\}/u,
  );
});
