import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(
  readFileSync(path.join(root, 'skill/manifest.json'), 'utf8'),
);
const bundle = readFileSync(
  path.join(root, 'skill', manifest.runtime),
  'utf8',
);
const BUNDLE_170_COMMIT = '8fd0921318a95059cc431dd328568f653013b599';
const BUNDLE_170_SHA256 =
  '25539a6745d431ded818d54e031fb094786f7cb217278e512ba264ddff74f765';
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TARGET_ID = '01a23a76-7603-7041-90de-8e31b94dfe14';
const PROJECT_ID = '01a1bf6d-8434-7b71-ba1d-ab9953caa5f0';
const ROOT = '/tmp/codex-plus-rollback';

const FIXTURE = `
  <nav data-app-navigation-rail="true">
    <div><div class="flex-col">
      <div class="tool-group">
        <button type="button" data-sidebar-destination="builtin:projects">
          <span><svg width="20" height="20"></svg></span>
        </button>
      </div>
      <button type="button" data-smart-shadow-entry="settings"
        aria-label="Smart Shadow 设置" title="Smart Shadow 设置">
        <span><svg width="24" height="24"></svg></span>
      </button>
    </div></div>
  </nav>
  <div id="app-shell-sidebar">
    <div data-sidebar-navigation-root="true">
      <nav aria-label="Chat history">
        <div class="header"></div>
        <div data-app-action-sidebar-scroll>
          <div data-app-action-sidebar-section
            data-app-action-sidebar-section-heading="Pinned"
            data-app-action-sidebar-section-collapsed="false">
            <div data-app-action-sidebar-thread-row
              data-app-action-sidebar-thread-id="local:${TARGET_ID}"
              data-app-action-sidebar-thread-pinned="true"
              data-app-action-sidebar-thread-title="主管｜codex-plus">
            </div>
          </div>
        </div>
      </nav>
    </div>
  </div>
`;

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function waitFor(probe, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await wait(50);
  }
  throw new Error('timed out');
}

class CDP {
  constructor(url) {
    this.url = url;
    this.nextID = 1;
    this.pending = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result ?? {});
    });
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, {once: true});
      this.socket.addEventListener('error', reject, {once: true});
    });
  }

  send(method, params = {}) {
    const id = this.nextID++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 20_000);
      this.pending.set(id, {resolve, reject, timer});
      this.socket.send(JSON.stringify({id, method, params}));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(JSON.stringify(result.exceptionDetails));
    }
    return result.result?.value;
  }

  close() {
    for (const request of this.pending.values()) clearTimeout(request.timer);
    this.pending.clear();
    this.socket?.close();
  }
}

async function launchPage(t) {
  assert.equal(existsSync(CHROME), true, `Chrome missing: ${CHROME}`);
  const server = http.createServer((_, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<!doctype html><html><head></head><body></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const pageURL = `http://127.0.0.1:${address.port}/`;
  const profile = mkdtempSync(
    path.join(os.tmpdir(), 'codex-plus-rollback-'),
  );
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-gpu',
      '--disable-sync',
      '--no-default-browser-check',
      '--no-first-run',
      '--remote-allow-origins=*',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      pageURL,
    ],
    {stdio: ['ignore', 'ignore', 'ignore']},
  );
  const activePort = path.join(profile, 'DevToolsActivePort');
  const port = await waitFor(() => {
    if (!existsSync(activePort)) return null;
    return Number(readFileSync(activePort, 'utf8').split('\n')[0]);
  });
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await response.json();
    return targets.find(value => value.type === 'page' && value.url === pageURL);
  });
  const cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.connect();
  t.after(async () => {
    cdp.send('Browser.close').catch(() => {});
    cdp.close();
    await new Promise(resolve => {
      if (chrome.exitCode !== null) resolve();
      else {
        chrome.once('exit', resolve);
        setTimeout(() => {
          chrome.kill('SIGKILL');
          resolve();
        }, 2_000);
      }
    });
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    rmSync(profile, {recursive: true, force: true});
  });
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', {url: pageURL});
  await waitFor(async () => await cdp.evaluate(
    `location.href === ${JSON.stringify(pageURL)} &&
      document.readyState === "complete" &&
      Boolean(document.body)`,
  ));
  return cdp;
}

test('bundle excludes bootstrap and Pin task lifecycles', () => {
  assert.match(manifest.version, /^1\.\d+\.\d+$/u);
  for (const removed of [
    'skill/runtime/supervisor-bootstrap.js',
    'Tests/supervisor-bootstrap.test.mjs',
    'docs/designs/project-supervisor-bootstrap.md',
  ]) {
    assert.equal(existsSync(path.join(root, removed)), false, removed);
  }
  for (const marker of [
    '__codexPlusSupervisorBootstrap = ',
    'smart-shadow.project-supervisor-bootstrap',
    'codex-plus.supervisor-bootstrap',
    'automation_update',
    'codex-plus.project-pin-board',
    'codex-plus.pin-board.v2.state.',
    'codex-plus.pin-board.v1.dispatch.',
    'codex-plus.pin-board.v3',
  ]) {
    assert.equal(bundle.includes(marker), false, marker);
  }
  assert.doesNotMatch(bundle, /\bthread\/start(?!ed)/u);
  assert.doesNotMatch(bundle, /\bturn\/start\b/u);
  assert.doesNotMatch(bundle, /\bthread\/queue\/add\b/u);
  assert.doesNotMatch(bundle, /\bthread\/resume\b/u);
  for (const retained of [
    '__smartShadowManagedWindow',
    '__codexPlusSkill',
    '__codexPlusProjectOrder',
    '__codexPlusSupervisorRelay',
    '__codexPlusPinProjectBoard',
    '__codexPlusProjectPersistence',
  ]) {
    assert.equal(bundle.includes(retained), true, retained);
  }
});

async function legacyBundle() {
  let source = '';
  try {
    source = execFileSync(
      'git',
      [
        '-C',
        root,
        'cat-file',
        '-p',
        `${BUNDLE_170_COMMIT}:skill/runtime/codex-plus.bundle.js`,
      ],
      {encoding: 'utf8', maxBuffer: 8 * 1024 * 1024},
    );
  } catch {
    const response = await fetch(
      `https://raw.githubusercontent.com/felixlark/codex-plus/${BUNDLE_170_COMMIT}/skill/runtime/codex-plus.bundle.js`,
    );
    assert.equal(response.ok, true, `legacy bundle HTTP ${response.status}`);
    source = await response.text();
  }
  const digest = createHash('sha256').update(source).digest('hex');
  assert.equal(digest, BUNDLE_170_SHA256);
  return source;
}

test('restored Pin runtime never revives the project bootstrap', async t => {
  const cdp = await launchPage(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    const project = {
      id: ${JSON.stringify(PROJECT_ID)},
      name: 'codex-plus',
      roots: [{path: ${JSON.stringify(ROOT)}}],
      metadata: {
        managerThreadId: ${JSON.stringify(TARGET_ID)},
        managerBindingSource: 'explicit_request',
        repository: 'felixlark/codex-plus',
        githubProject: '',
        githubProjectOwner: 'smart-shadow',
        heartbeat: {automationId: 'codex-plus'},
        codex_plus_manual_hold: 'false',
        registry_source:
          'https://github.com/felixlark/codex-plus/issues/91',
      },
      createdAt: 1,
      updatedAt: 2,
    };
    const officialProject = {
      ...project,
      metadata: {
        managerThreadId: ${JSON.stringify(TARGET_ID)},
        managerBindingSource: 'explicit_request',
        repository: 'felixlark/codex-plus',
        githubProject: '',
        githubProjectOwner: 'smart-shadow',
        heartbeat: {automationId: 'codex-plus'},
        manual_hold: 'false',
        registry_source:
          'https://github.com/felixlark/codex-plus/issues/91',
      },
    };
    const thread = {
      id: ${JSON.stringify(TARGET_ID)},
      name: '主管｜codex-plus',
      cwd: ${JSON.stringify(ROOT)},
      gitInfo: {
        originUrl: 'git@github.com:felixlark/codex-plus.git',
      },
      section: {id: 'pinned-section', name: 'Pinned', appearance: null},
      status: {type: 'idle', activeFlags: []},
      canAcceptDirectInput: true,
      modelProvider: 'openai',
      source: 'vscode',
      createdAt: 1,
      updatedAt: 2,
      turns: [],
    };
    globalThis.__rollbackTest = {requests: [], deliveries: 0};
    globalThis.__codexPlusAppServerPort = {
      postMessage(message, transfer) {
        const port = transfer?.[0];
        if (!port) return;
        setTimeout(() => {
          port.onmessage?.(new MessageEvent('message', {
            data: {
              result: {
                data: [officialProject],
                nextCursor: null,
              },
            },
          }));
        }, 0);
      },
    };
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {
          catalogEntries: [],
          workspaceRootOptions: {labels: {}, roots: []},
        };
      },
      async sendMessageFromView(message) {
        const request = message.request;
        globalThis.__rollbackTest.requests.push({
          method: request.method,
          params: request.params,
        });
        let result = {};
        if (request.method === 'project/list') {
          result = {data: [project], nextCursor: null};
        } else if (request.method === 'thread/read') {
          result = {thread};
        } else if (request.method === 'config/read') {
          result = {
            layers: [{
              name: {type: 'user', file: '/tmp/config.toml'},
            }],
          };
        }
        const response = {id: request.id, result};
        queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
          data: {type: 'mcp-response', hostId: 'local', message: response},
        })));
      },
    };
    localStorage.setItem(
      'codex-plus.pin-board.v1.dispatch.${PROJECT_ID}',
      JSON.stringify({key: 'preserved-user-data', phase: 'sent'})
    );
    sessionStorage.clear();
    return true;
  })()`);
  await cdp.evaluate(bundle);
  await waitFor(async () => await cdp.evaluate(
    'globalThis.__codexPlusSkill?.status?.().installed === true',
  ));
  const probe = `(() => {
    const relay = globalThis.__codexPlusSupervisorRelay;
    if (relay?.deliver && !relay.__rollbackWrapped) {
      const original = relay.deliver;
      relay.deliver = async payload => {
        globalThis.__rollbackTest.deliveries += 1;
        return original(payload);
      };
      relay.__rollbackWrapped = true;
    }
    const skill = globalThis.__codexPlusSkill?.status?.() ?? {};
    return {
      pinRuntime: typeof globalThis.__codexPlusPinProjectBoard,
      bootstrapRuntime: typeof globalThis.__codexPlusSupervisorBootstrap,
      relay: typeof relay?.deliver === 'function',
      projectOrder:
        globalThis.__codexPlusProjectOrder?.status?.().installed === true,
      projectPersistence:
        Boolean(globalThis.__codexPlusProjectPersistence),
      version: skill.version ?? '',
      hasPinField: Object.hasOwn(skill, 'pinProjectBoard'),
      deliveries: globalThis.__rollbackTest.deliveries,
      pinWindow: sessionStorage.getItem(
        'codex-plus.pin-board.window-id.v1'
      ),
      pinKeys: Object.keys(localStorage).filter(key =>
        key.startsWith('codex-plus.pin-board.')
      ),
      bootstrapKeys: Object.keys(localStorage).filter(key =>
        key.startsWith('codex-plus.supervisor-bootstrap.')
      ),
      methods: globalThis.__rollbackTest.requests.map(item => item.method),
    };
  })()`;
  const initial = await cdp.evaluate(probe);
  assert.equal(initial.pinRuntime, 'object');
  assert.equal(initial.bootstrapRuntime, 'undefined');
  assert.equal(initial.relay, true);
  assert.equal(initial.projectOrder, false);
  assert.equal(initial.projectPersistence, true);
  assert.equal(initial.version, manifest.version);
  assert.equal(initial.hasPinField, true);
  assert.match(initial.pinWindow, /^[0-9a-f-]{36}$/u);
  assert.equal(
    initial.pinKeys.includes(
      `codex-plus.pin-board.v1.dispatch.${PROJECT_ID}`,
    ),
    true,
  );
  assert.deepEqual(initial.bootstrapKeys, []);

  await cdp.evaluate(`(() => {
    const section = document.querySelector(
      '[data-app-action-sidebar-section]'
    );
    const row = section.querySelector(
      '[data-app-action-sidebar-thread-row]'
    );
    row.setAttribute('data-app-action-sidebar-thread-pinned', 'false');
    section.setAttribute(
      'data-app-action-sidebar-section-heading',
      'Projects'
    );
    row.remove();
    return true;
  })()`);
  await wait(1_000);
  const settled = await cdp.evaluate(probe);
  assert.equal(settled.deliveries, 0);
  assert.match(settled.pinWindow, /^[0-9a-f-]{36}$/u);
  assert.equal(
    settled.pinKeys.includes(
      `codex-plus.pin-board.v1.dispatch.${PROJECT_ID}`,
    ),
    true,
  );
  assert.equal(initial.pinKeys.length >= 1, true);
  assert.deepEqual(settled.bootstrapKeys, []);
  for (const method of [
    'thread/start',
    'thread/name/set',
    'turn/start',
    'thread/queue/add',
    'thread/resume',
    'mcpServer/tool/call',
  ]) {
    assert.equal(settled.methods.includes(method), false, method);
  }
  assert.equal(settled.methods.includes('project/list'), false);
  assert.equal(settled.methods.includes('thread/read'), false);
  const preserved = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    'codex-plus.pin-board.v1.dispatch.${PROJECT_ID}'
  ))`);
  assert.deepEqual(preserved, {key: 'preserved-user-data', phase: 'sent'});
});

test('hot upgrade from 1.7.0 cannot revive the removed lifecycle', async t => {
  const legacyBundleSource = await legacyBundle();
  assert.match(legacyBundleSource, /const VERSION = "1\.7\.0";/u);
  assert.match(
    legacyBundleSource,
    /__codexPlusSupervisorBootstrapRetry = timer;/u,
  );
  const cdp = await launchPage(t);
  await cdp.evaluate(`(() => {
    const project = {
      id: ${JSON.stringify(PROJECT_ID)},
      name: 'codex-plus',
      roots: [{path: ${JSON.stringify(ROOT)}}],
      metadata: {
        managerThreadId: ${JSON.stringify(TARGET_ID)},
        managerBindingSource: 'explicit_request',
        repository: 'felixlark/codex-plus',
        githubProject: 'smart-shadow#15',
        githubProjectOwner: 'smart-shadow',
        heartbeat: {automationId: 'codex-plus'},
        codex_plus_manual_hold: 'false',
        registry_source:
          'https://github.com/felixlark/codex-plus/issues/91',
      },
      createdAt: 1,
      updatedAt: 2,
    };
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    localStorage.clear();
    sessionStorage.clear();
    globalThis.__upgradeTest = {
      project,
      requests: [],
      bridgeInstalled: false,
    };
    return true;
  })()`);
  await cdp.evaluate(legacyBundleSource);
  const legacy = await waitFor(async () => {
    const state = await cdp.evaluate(`(() => ({
      retry: Boolean(globalThis.__codexPlusSupervisorBootstrapRetry),
      pin: typeof globalThis.__codexPlusPinProjectBoard,
      bootstrap: typeof globalThis.__codexPlusSupervisorBootstrap,
    }))()`);
    return state.retry ? state : null;
  });
  assert.equal(legacy.pin, 'object');
  assert.equal(legacy.bootstrap, 'undefined');

  await cdp.evaluate(bundle);
  await waitFor(async () => await cdp.evaluate(
    `globalThis.__codexPlusSkill?.status?.().version
      === ${JSON.stringify(manifest.version)}`,
  ));
  const cleared = await cdp.evaluate(`(() => ({
    retry: typeof globalThis.__codexPlusSupervisorBootstrapRetry,
    pin: typeof globalThis.__codexPlusPinProjectBoard,
    bootstrap: typeof globalThis.__codexPlusSupervisorBootstrap,
    factory: typeof globalThis.__codexPlusSupervisorBootstrapFactory,
  }))()`);
  assert.equal(cleared.retry, 'undefined');
  assert.equal(cleared.pin, 'object');
  assert.equal(cleared.bootstrap, 'undefined');
  assert.equal(cleared.factory, 'undefined');

  await cdp.evaluate(`(() => {
    const project = globalThis.__upgradeTest.project;
    const officialProject = {
      ...project,
      metadata: {
        managerThreadId: ${JSON.stringify(TARGET_ID)},
        managerBindingSource: 'explicit_request',
        repository: 'felixlark/codex-plus',
        githubProject: 'smart-shadow#15',
        githubProjectOwner: 'smart-shadow',
        heartbeat: {automationId: 'codex-plus'},
        manual_hold: 'false',
        registry_source:
          'https://github.com/felixlark/codex-plus/issues/91',
      },
    };
    const thread = {
      id: ${JSON.stringify(TARGET_ID)},
      name: '主管｜codex-plus',
      cwd: ${JSON.stringify(ROOT)},
      gitInfo: {
        originUrl: 'git@github.com:felixlark/codex-plus.git',
      },
      section: {id: 'pinned-section', name: 'Pinned', appearance: null},
      status: {type: 'idle', activeFlags: []},
      canAcceptDirectInput: true,
      modelProvider: 'openai',
      source: 'vscode',
      createdAt: 1,
      updatedAt: 2,
      turns: [],
    };
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {
          catalogEntries: [],
          workspaceRootOptions: {labels: {}, roots: []},
        };
      },
      async sendMessageFromView(message) {
        const request = message.request;
        globalThis.__upgradeTest.requests.push({
          method: request.method,
          params: request.params,
        });
        let result = {};
        if (request.method === 'project/list') {
          result = {data: [project], nextCursor: null};
        } else if (request.method === 'thread/read') {
          result = {thread};
        } else if (request.method === 'config/read') {
          result = {
            layers: [{
              name: {type: 'user', file: '/tmp/config.toml'},
            }],
          };
        }
        const response = {id: request.id, result};
        queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
          data: {type: 'mcp-response', hostId: 'local', message: response},
        })));
      },
    };
    globalThis.__upgradeTest.bridgeInstalled = true;
    globalThis.__codexPlusAppServerPort = {
      postMessage(message, transfer) {
        const port = transfer?.[0];
        if (!port) return;
        setTimeout(() => {
          port.onmessage?.(new MessageEvent('message', {
            data: {
              result: {
                data: [officialProject],
                nextCursor: null,
              },
            },
          }));
        }, 0);
      },
    };
    return true;
  })()`);
  await wait(2_500);
  await cdp.evaluate(`(() => {
    const section = document.querySelector(
      '[data-app-action-sidebar-section]'
    );
    const row = section.querySelector(
      '[data-app-action-sidebar-thread-row]'
    );
    row.setAttribute('data-app-action-sidebar-thread-pinned', 'false');
    section.setAttribute(
      'data-app-action-sidebar-section-heading',
      'Projects'
    );
    row.remove();
    return true;
  })()`);
  await wait(1_500);
  const after = await cdp.evaluate(`(() => ({
    retry: typeof globalThis.__codexPlusSupervisorBootstrapRetry,
    pin: typeof globalThis.__codexPlusPinProjectBoard,
    bootstrap: typeof globalThis.__codexPlusSupervisorBootstrap,
    factory: typeof globalThis.__codexPlusSupervisorBootstrapFactory,
    methods: globalThis.__upgradeTest.requests.map(item => item.method),
    bootstrapKeys: Object.keys(localStorage).filter(key =>
      key.startsWith('codex-plus.supervisor-bootstrap.')
    ),
    pinKeys: Object.keys(localStorage).filter(key =>
      key.startsWith('codex-plus.pin-board.')
    ),
  }))()`);
  assert.equal(after.retry, 'undefined');
  assert.equal(after.pin, 'object');
  assert.equal(after.bootstrap, 'undefined');
  assert.equal(after.factory, 'undefined');
  assert.deepEqual(after.bootstrapKeys, []);
  assert.deepEqual(after.methods, []);
  for (const forbidden of [
    'thread/start',
    'thread/name/set',
    'turn/start',
    'thread/queue/add',
    'thread/resume',
    'thread/metadata/update',
    'mcpServer/tool/call',
    'automation_update',
  ]) {
    assert.equal(after.methods.includes(forbidden), false, forbidden);
  }
});
