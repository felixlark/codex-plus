import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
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
if [[ ! -e "$FAKE_STATE_FILE" ]]; then
  touch "$FAKE_STATE_FILE"
  printf 'ORIGINAL_TAB=dashboard-root-departments\\n'
  exit 0
fi
if [[ -n "\${FAKE_WAIT_ERROR:-}" ]]; then
  printf '%s\\n' "$FAKE_WAIT_ERROR" >&2
  exit 1
fi
printf 'OK:%s\\n' "$FAKE_STATUS"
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

function runStatusFixture(t, mode, expectedVersion = '9.8.7') {
  const base = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-cdp-mode-'));
  t.after(() => rmSync(base, {recursive: true, force: true}));
  const helper = path.join(root, 'scripts/codex-plus-reload-status.py');
  const fixture = path.join(root, 'Tests/Fixtures/cdp-status-server.py');
  const home = path.join(base, 'home');
  const hostDir = path.join(
    home,
    'Library/Application Support/SmartShadow/codex-window',
  );
  mkdirSync(hostDir, {recursive: true});
  const portFile = path.join(base, 'port');
  const fixtureProcess = spawn('python3', [fixture, portFile], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {...process.env, CDP_STATUS_TARGET_MODE: mode},
  });
  t.after(() => fixtureProcess.kill('SIGTERM'));
  const deadline = Date.now() + 5000;
  while (!existsSync(portFile) && Date.now() < deadline) {
    spawnSync('sleep', ['0.05']);
  }
  assert.equal(existsSync(portFile), true, 'CDP fixture did not start');
  const httpPort = Number(
    readFileSync(portFile, 'utf8').trim().split(':')[0],
  );
  writeFileSync(
    path.join(hostDir, 'host.json'),
    JSON.stringify({
      schema: 'smart-shadow.managed-codex-host/v1',
      pid: fixtureProcess.pid,
      port: httpPort,
      endpoint: `ws://127.0.0.1:${httpPort}/devtools/browser/test`,
      nonce: 'fixture-managed-nonce',
    }),
  );
  return spawnSync('python3', [helper, expectedVersion], {
    encoding: 'utf8',
    env: {...process.env, HOME: home},
  });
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
      FAKE_WAIT_ERROR: '发现 3 个 Codex 主页面，拒绝猜测',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /发现 3 个 Codex 主页面，拒绝猜测/);
});

test('reload-codex-plus uses the stable menu entry and settings status', () => {
  const source = readFileSync(reloadScript, 'utf8');

  assert.match(source, /reloadCodexPlus:/u);
  assert.match(source, /menu bar item "操作" of menu bar 1/u);
  assert.match(source, /ORIGINAL_TAB=/u);
  assert.match(source, /dashboard-root-settings/u);
  assert.match(source, /findStatusButton/u);
  assert.match(source, /findErrorText/u);
  assert.match(source, /当前错误/u);
  assert.match(source, /settingsRowNamed/u);
  assert.match(source, /settingsPage/u);
  assert.doesNotMatch(source, /selectedSettingsSection/u);
  assert.doesNotMatch(source, /originalSettingsSection/u);
  assert.match(source, /restoreOriginalView/u);
  assert.match(source, /managedPageStatus/u);
  assert.match(source, /managed status reader/u);
  assert.doesNotMatch(source, /未找到 SmartShadow 设置分类：Codex/u);
  assert.match(source, /发现多个“重载 Codex Plus”菜单项，拒绝猜测/u);
  assert.match(source, /发现多个 Codex Plus 状态按钮，拒绝猜测/u);
  assert.doesNotMatch(source, /collectReloadButtons/u);
  assert.doesNotMatch(source, /identifierValue is "reload-codex-plus"/u);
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

test('managed CDP status helper validates host record and both role pages', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-cdp-status-'));
  t.after(() => rmSync(base, {recursive: true, force: true}));
  const helper = path.join(root, 'scripts/codex-plus-reload-status.py');
  const fixture = path.join(root, 'Tests/Fixtures/cdp-status-server.py');
  const home = path.join(base, 'home');
  const hostDir = path.join(home, 'Library/Application Support/SmartShadow/codex-window');
  mkdirSync(hostDir, {recursive: true});
  const portFile = path.join(base, 'port');
  const fixtureProcess = spawn('python3', [fixture, portFile], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => fixtureProcess.kill('SIGTERM'));
  const deadline = Date.now() + 5000;
  while (!existsSync(portFile) && Date.now() < deadline) {
    spawnSync('sleep', ['0.05']);
  }
  assert.equal(existsSync(portFile), true, 'CDP fixture did not start');
  const [httpPort, websocketPort] = readFileSync(portFile, 'utf8').trim().split(':').map(Number);
  writeFileSync(
    path.join(hostDir, 'host.json'),
    JSON.stringify({
      schema: 'smart-shadow.managed-codex-host/v1',
      port: httpPort,
      endpoint: `ws://127.0.0.1:${httpPort}/devtools/browser/test`,
      nonce: 'fixture-managed-nonce',
    }),
  );
  process.env.CODEX_PLUS_TEST_WEBSOCKET_PORT = String(websocketPort);

  const ok = spawnSync('python3', [helper, '9.8.7'], {
    encoding: 'utf8',
    env: {...process.env, HOME: home},
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^Codex Plus 9\.8\.7 已重载$/m);

  const mismatch = spawnSync('python3', [helper, '1.2.3'], {
    encoding: 'utf8',
    env: {...process.env, HOME: home},
  });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /版本与安装清单不一致/);
});

test('managed CDP status helper fails closed for malformed host records', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-cdp-fail-'));
  t.after(() => rmSync(base, {recursive: true, force: true}));
  const helper = path.join(root, 'scripts/codex-plus-reload-status.py');
  const home = path.join(base, 'home');
  const hostDir = path.join(home, 'Library/Application Support/SmartShadow/codex-window');
  mkdirSync(hostDir, {recursive: true});
  const cases = [
    [{schema: 'wrong', port: 1234, endpoint: 'ws://127.0.0.1:1234/devtools/browser/x'}, /schema/],
    [{schema: 'smart-shadow.managed-codex-host/v1', port: 1234, endpoint: 'ws://example.com:1234'}, /endpoint/],
    [{schema: 'smart-shadow.managed-codex-host/v1', port: 1234, endpoint: 'ws://127.0.0.1:9999/devtools/browser/x'}, /不一致/],
    [{schema: 'smart-shadow.managed-codex-host/v1', port: 1234, endpoint: 'ws://127.0.0.1:1234/devtools/browser/x'}, /nonce/],
    [{schema: 'smart-shadow.managed-codex-host/v1', port: 1234, endpoint: 'ws://127.0.0.1:1234/devtools/browser/x', nonce: 'test-nonce'}, /target/],
  ];
  for (const [record, expected] of cases) {
    writeFileSync(path.join(hostDir, 'host.json'), JSON.stringify(record));
    const result = spawnSync('python3', [helper, '9.8.7'], {
      encoding: 'utf8',
      env: {...process.env, HOME: home},
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test('managed CDP status helper fails closed for incomplete or conflicting role pages', t => {
  const cases = [
    ['single', /必须恰好为 2 个/u],
    ['shared_target', /受管页面目标/u],
    ['wrong_target', /受管页面目标/u],
    ['duplicate', /角色重复: secretary-office/u],
    ['wrong_nonce', /角色或 nonce 参数无效/u],
  ];
  for (const [mode, expected] of cases) {
    const result = runStatusFixture(t, mode);
    assert.equal(result.status, 1, `${mode}: ${result.stdout}`);
    assert.match(result.stderr, expected);
  }
});

test('reload wait keeps polling through transient helper errors and old versions', () => {
  const source = readFileSync(reloadScript, 'utf8');
  assert.match(source, /if pageStatus starts with "错误:" then\n\s+set failureText to text 6 through -1 of pageStatus\n\s+else\n\s+set failureText to "受管页面版本尚未匹配"/u);
  assert.doesNotMatch(source, /if pageStatus starts with "错误:" then\n\s+set failureText[\s\S]{0,80}exit repeat/u);
  assert.match(source, /set deadline to \(current date\) \+ timeoutSeconds/u);
  assert.match(source, /if \(current date\) > deadline then/u);
  assert.match(source, /error failureText/u);
});


test('read-only diagnostics distinguish an unbound pair from missing sidebar preload', t => {
  for (const mode of ['unbound','no_bootstrap','valid']) {
    const result = runStatusFixture(t,mode,'--diagnose');
    assert.equal(result.status,mode==='valid'?0:1,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-managed-nonce|not-for-output|devtools/u);
    const report=JSON.parse(result.stdout);
    assert.equal(report.pages,2);
    assert.equal(report.verifiedRoleURLs,mode==='unbound'?0:2);
    assert.equal(report.counts.bootstrap,mode==='valid'?2:0);
    if(mode==='unbound')assert.match(result.stderr,/未唯一映射/u);
    if(mode==='no_bootstrap')assert.match(result.stderr,/侧栏初始化/u);
    assert.doesNotMatch(result.stdout,/已重载/u);
  }
});
