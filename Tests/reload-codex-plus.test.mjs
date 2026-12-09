import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const reloadScript = path.join(root, 'scripts/reload-codex-plus');

function makeFixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-reload-'));
  const bin = path.join(base, 'bin');
  const skillRoot = path.join(base, 'skill');
  const state = path.join(base, 'clicked');
  mkdirSync(bin);
  mkdirSync(skillRoot);
  writeFileSync(
    path.join(skillRoot, 'manifest.json'),
    JSON.stringify({version: '1.2.1'}),
  );
  const fakeOsascript = path.join(bin, 'osascript');
  writeFileSync(
    fakeOsascript,
    `#!/bin/bash
set -euo pipefail
if [[ -n "\${FAKE_CLICK_ERROR:-}" ]]; then
  printf '%s\\n' "$FAKE_CLICK_ERROR" >&2
  exit 1
fi
if [[ ! -e "$FAKE_STATE_FILE" ]]; then
  touch "$FAKE_STATE_FILE"
  printf 'clicked\\n'
  exit 0
fi
printf '%s\\n' "$FAKE_STATUS"
`,
  );
  chmodSync(fakeOsascript, 0o755);
  return {
    base,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CODEX_PLUS_SKILL_ROOT: skillRoot,
      CODEX_PLUS_RELOAD_TIMEOUT_SECONDS: '2',
      FAKE_STATE_FILE: state,
      FAKE_STATUS: 'Codex Plus 1.2.1 已重载',
    },
  };
}

test('reload-codex-plus clicks and waits for the installed version', t => {
  const fixture = makeFixture();
  t.after(() => rmSync(fixture.base, {recursive: true, force: true}));
  const result = spawnSync(reloadScript, [], {
    encoding: 'utf8',
    env: fixture.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^RELOADED_CODEX_PLUS=1\.2\.1$/m);
  assert.match(result.stdout, /^RELOAD_STATUS=Codex Plus 1\.2\.1 已重载$/m);
});

test('reload-codex-plus reports the SmartShadow reload failure', t => {
  const fixture = makeFixture();
  t.after(() => rmSync(fixture.base, {recursive: true, force: true}));
  const result = spawnSync(reloadScript, [], {
    encoding: 'utf8',
    env: {
      ...fixture.env,
      FAKE_STATUS: '发现 3 个 Codex 主页面，拒绝猜测',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /发现 3 个 Codex 主页面，拒绝猜测/);
});

test('reload-codex-plus finds the nested SwiftUI toolbar AX button', () => {
  const source = readFileSync(reloadScript, 'utf8');

  assert.match(source, /on collectReloadButtons/u);
  assert.match(
    source,
    /value of attribute "AXIdentifier" of candidateElement/u,
  );
  assert.match(source, /identifierValue is "reload-codex-plus"/u);
  assert.match(source, /发现多个“重载 Codex Plus”按钮，拒绝猜测/u);
});

test('reload-codex-plus AppleScript blocks compile', t => {
  const source = readFileSync(reloadScript, 'utf8');
  const blocks = [
    ...source.matchAll(/<<'APPLESCRIPT'\n([\s\S]*?)\nAPPLESCRIPT/gu),
  ].map(match => match[1]);
  assert.equal(blocks.length, 2);

  const base = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-applescript-'));
  t.after(() => rmSync(base, {recursive: true, force: true}));
  for (const [index, block] of blocks.entries()) {
    const sourcePath = path.join(base, `block-${index}.applescript`);
    const compiledPath = path.join(base, `block-${index}.scpt`);
    writeFileSync(sourcePath, block);
    const result = spawnSync(
      'osacompile',
      ['-o', compiledPath, sourcePath],
      {encoding: 'utf8'},
    );
    assert.equal(result.status, 0, result.stderr);
  }
});
