import {createHash} from 'node:crypto';
import vm from 'node:vm';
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
  const skill=path.join(home,'.agents/skills/codex-plus');
  mkdirSync(path.join(skill,'runtime'),{recursive:true});
  const digest=createHash('sha256').update('fixture').digest('hex');
  writeFileSync(path.join(skill,'runtime/codex-plus.bundle.js'),mode==='wrong_bundle'?'other':'fixture');
  writeFileSync(path.join(skill,'manifest.json'),JSON.stringify({
    ...JSON.parse(readFileSync(path.join(root,'skill/manifest.json'),'utf8')),
    version:'9.8.7', ...(mode==='wrong_name'?{name:'other'}:{}),
  }));
  const portFile = path.join(base, 'port');
  const fixtureProcess = spawn('python3', [fixture, portFile], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {...process.env, CDP_STATUS_TARGET_MODE: mode, FIXTURE_DIGEST:digest},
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
      managedPage: mode==='no_proof'?undefined:{
        targetId:'supervisor-specialist',windowId:'native-1',documentEpoch:'epoch-a',bundleSHA256:digest,
      },
      port: httpPort,
      endpoint: `ws://127.0.0.1:${httpPort}/devtools/browser/test`,
      nonce: 'fixture-managed-nonce',
    }),
  );
  return spawnSync('python3', [helper, expectedVersion], {
    encoding: 'utf8',
    env: {...process.env, HOME: home,CODEX_PLUS_SKILL_ROOT:skill},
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

test('managed CDP status helper verifies one specialist page and the installed artifact', t => {
  const ok=runStatusFixture(t,'valid');
  assert.equal(ok.status,0,ok.stderr);
  assert.match(ok.stdout,/^Codex Plus 9.8.7 已重载$/m);
  for (const mode of ['plain_first', 'plain_last']) {
    const result = runStatusFixture(t, mode);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Codex Plus 9.8.7 已重载$/m);
  }
  const mismatch=runStatusFixture(t,'valid','1.2.3');
  assert.equal(mismatch.status,1);
  assert.match(mismatch.stderr,/版本与安装清单不一致/);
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
    [{schema: 'smart-shadow.managed-codex-host/v1', port: 1234, endpoint: 'ws://127.0.0.1:1234/devtools/browser/x', nonce: 'test-nonce'}, /进程未核实/],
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
    ['empty', /必须恰好为 1 个/u],
    ['unbound_pair', /必须恰好为 1 个/u],
    ['same_id', /必须恰好为 1 个/u],
    ['alias_socket', /必须恰好为 1 个/u],
    ['same_socket', /必须恰好为 1 个/u],
    ['other_claim', /必须恰好为 1 个/u],
    ['duplicate', /必须恰好为 1 个/u],
    ['secretary', /角色或 nonce/u],
    ['unbound', /角色或 nonce/u],
    ['wrong_target', /受管页面目标/u],
    ['no_proof', /宿主未确认/u],
    ['missing_marker', /文档代次不一致/u],
    ['changed_document', /文档代次不一致/u],
    ['changed_window', /文档代次不一致/u],
    ['wrong_name', /清单来源无效/u],
    ['wrong_bundle', /制品与安装文件不一致/u],
    ['no_runtime', /运行时未加载/u],
    ['waiting', /运行时未加载/u],
    ['no_bootstrap', /侧栏初始化/u],
    ['no_baseline', /授权基线/u],
    ['conflict', /映射未核实/u],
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


test('single-page diagnostics separate bootstrap, baseline and persistence', t => {
  for (const mode of ['no_bootstrap','no_baseline','conflict','valid']) {
    const result = runStatusFixture(t,mode,'--diagnose');
    assert.equal(result.status,mode==='valid'?0:1,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-managed-nonce|not-for-output|devtools|epoch-a/u);
    const report=JSON.parse(result.stdout);
    assert.equal(report.identityMatched,true);
    assert.equal(report.bootstrap,mode!=='no_bootstrap');
    assert.equal(report.baseline,mode!=='no_baseline');
    assert.equal(report.ready,mode!=='conflict');
    assert.doesNotMatch(result.stdout,/已重载/u);
  }
});

test('diagnostic checks managed reader availability without invoking it or accepting the legacy bridge',()=>{
  const helper=readFileSync(path.join(root,'scripts/codex-plus-reload-status.py'),'utf8');
  const probe=helper.match(/PROBE = """([\s\S]*?)"""/u)[1];
  const context=vm.createContext({
    document:{readyState:'complete',documentElement:{dataset:{}}},
    electronBridge:{sendMessageFromView(){},getInitialSidebarBootstrap(){assert.fail('legacy read');}},
  });
  assert.equal(vm.runInContext(probe,context).bootstrap,false);
  context.__smartShadowManagedSidebar={read(){assert.fail('diagnostic should not read data');}};
  const flags=vm.runInContext(probe,context);
  assert.equal(flags.bootstrap,true);
  assert.equal(flags.baseline,false);
  assert.equal(flags.ready,false);
});

test('reload accepts only verified local partial mappings and reports degraded coverage', t=>{
  const helper=readFileSync(path.join(root,'scripts/codex-plus-reload-status.py'),'utf8');
  const probe=helper.match(/PROBE = """([\s\S]*?)"""/u)[1];
  const sample=patch=>{
    const projectPersistence={phase:'partial',mode:'local-read-only',baselineVerified:true,
      reason:'mapping-unresolved',unresolved:5,...patch};
    return vm.runInNewContext(probe,{
      document:{readyState:'complete',documentElement:{dataset:{}}},
      __codexPlusSkill:{status:()=>({projectPersistence})},
    });
  };
  assert.equal(sample({}).ready,true);
  assert.equal(sample({unresolved:1}).partial,true);
  for(const invalid of [{phase:'blocked'},{phase:'initializing'},{baselineVerified:false},
    {mode:'legacy'},{reason:'page-binding-changed'},{unresolved:0},{unresolved:-1},
    {unresolved:'1'},{unresolved:1.5},{unresolved:NaN},{phase:'ready'}]){
    assert.equal(sample(invalid).ready,false,JSON.stringify(invalid));
  }
  const diagnostic=runStatusFixture(t,'partial','--diagnose');
  assert.equal(diagnostic.status,0,diagnostic.stderr);
  assert.equal(JSON.parse(diagnostic.stdout).partial,true);
  const receipt=runStatusFixture(t,'partial');
  assert.equal(receipt.status,0,receipt.stderr);
  assert.equal(receipt.stdout.trim(),'Codex Plus 9.8.7 已重载');
});
