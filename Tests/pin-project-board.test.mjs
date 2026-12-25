import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const RUNTIME = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../skill/runtime/pin-project-board.js',
  ),
  'utf8',
);
const ADAPTER_RUNTIME = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../skill/runtime/app-server-adapter.js',
  ),
  'utf8',
);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const PROJECT_ID = '01a1bf6d-8434-7b71-ba1d-ab9953caa5f0';
const THREAD_ID = '01a23a76-7603-7041-90de-8e31b94dfe14';
const ROOT = '/fixtures/codex-plus';
const REPOSITORY = 'felixlark/codex-plus';
const LIFECYCLE_KEY = `codex-plus.pin-board.v2.state.${PROJECT_ID}`;
const LEGACY_KEY = `codex-plus.pin-board.v1.dispatch.${PROJECT_ID}`;

function metadata(overrides = {}) {
  return {
    managerThreadId: THREAD_ID,
    managerBindingSource: 'explicit_request',
    repository: REPOSITORY,
    githubProject: '',
    githubProjectOwner: 'smart-shadow',
    heartbeat: {automationId: 'codex-plus', rrule: 'FREQ=HOURLY;BYMINUTE=0,30;BYSECOND=0'},
    manual_hold: 'false',
    registry_source: 'https://github.com/felixlark/codex-plus/issues/91',
    ...overrides,
  };
}

function project(overrides = {}) {
  return {
    id: PROJECT_ID,
    name: 'codex-plus',
    metadata: metadata(),
    roots: [{path: ROOT}],
    createdAt: 1,
    updatedAt: 2,
    recencyAt: null,
    ...overrides,
  };
}

function thread(overrides = {}) {
  return {
    id: THREAD_ID,
    name: '主管｜codex-plus',
    cwd: ROOT,
    gitInfo: {originUrl: 'git@github.com:felixlark/codex-plus.git'},
    section: {id: 'pinned-section', name: 'Pinned', appearance: null},
    status: {type: 'idle', activeFlags: []},
    canAcceptDirectInput: true,
    modelProvider: 'openai',
    source: 'vscode',
    createdAt: 1,
    updatedAt: 2,
    turns: [],
    ...overrides,
  };
}

function pinnedDOM(pinned = true, collapsed = false) {
  return `
    <div data-app-action-sidebar-section
      data-app-action-sidebar-section-heading="Pinned"
      data-app-action-sidebar-section-collapsed="${collapsed}">
      ${pinned ? `
        <div data-app-action-sidebar-thread-row
          data-app-action-sidebar-thread-id="local:${THREAD_ID}"
          data-app-action-sidebar-thread-pinned="true"
          data-app-action-sidebar-thread-title="主管｜codex-plus"></div>
      ` : ''}
    </div>
  `;
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function waitFor(probe, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await wait(40);
  }
  throw lastError ?? new Error('timed out');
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

async function launchRuntime(t) {
  assert.equal(existsSync(CHROME), true, `Chrome missing: ${CHROME}`);
  const runtimeModule = `export const __webpack_require__ = id => {
    globalThis.__pinTestModuleId = id;
    if (id !== 'GaA7') return undefined;
    return globalThis.__pinTestModuleFactory
      ? {appServices: globalThis.__pinTestModuleFactory()}
      : undefined;
  };`;
  const server = http.createServer((request, response) => {
    if (request.url === '/runtime.mjs') {
      response.writeHead(200, {'content-type': 'text/javascript; charset=utf-8'});
      response.end(runtimeModule);
      return;
    }
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<!doctype html><html><head></head><body></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  const profile = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-pin-test-'));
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
      url,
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
    return targets.find(value => value.type === 'page' && value.url === url);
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
  await cdp.send('Page.navigate', {url});
  await waitFor(async () => await cdp.evaluate(
    `location.href === ${JSON.stringify(url)} &&
      document.readyState === "complete" &&
      Boolean(document.body)`,
  ));
  cdp.pageURL = url;
  cdp.debugPort = port;
  cdp.runtimeModuleURL = new URL('/runtime.mjs', url).href;
  return cdp;
}

async function openRuntimePage(t, cdp) {
  const response = await fetch(
    `http://127.0.0.1:${cdp.debugPort}/json/new?` +
      encodeURIComponent(cdp.pageURL),
    {method: 'PUT'},
  );
  const target = await response.json();
  const page = new CDP(target.webSocketDebuggerUrl);
  await page.connect();
  t.after(() => page.close());
  await page.send('Page.enable');
  await waitFor(async () => await page.evaluate(
    `location.href === ${JSON.stringify(cdp.pageURL)} &&
      document.readyState === "complete" &&
      Boolean(document.body)`,
  ));
  return page;
}

async function installFixture(cdp, {
  pinned = true,
  collapsed = false,
  projectData = project(),
  projects = null,
  exposeAppServices = true,
  moduleRuntime = null,
  threadData = thread(),
  failProjectList = false,
  failThreadRead = false,
  threadReadDelayMs = 0,
  windowId = 'current-window',
  preloadWindows = null,
  resetStorage = true,
  failOfficialProjectList = false,
  initialStorage = {},
} = {}) {
  await cdp.evaluate(`(() => {
    globalThis.__pinTestCleanupOfficial?.();
    globalThis.__codexPlusAppServerAdapter?.dispose?.();
    delete globalThis.__codexPlusAppServerAdapter;
    delete window.__codexPlusAppServerAdapter;
    delete globalThis.appServices;
    delete globalThis.__codexPlusAppServices;
    const controller = new AbortController();
    globalThis.__pinTestCleanupOfficial = () => controller.abort();
    if (${JSON.stringify(resetStorage)}) localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem(
      'codex-plus.pin-board.window-id.v1',
      ${JSON.stringify(windowId)}
    );
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(pinned, collapsed))};
    globalThis.__pinTest = {
      requests: [],
      unexpectedStorage: [],
      methods: [],
      config: ${JSON.stringify({
        projects: projects ?? [projectData],
        thread: threadData,
        failProjectList,
        failThreadRead,
        threadReadDelayMs,
        failOfficialProjectList,
      })},
    };
    const generated = 'ccc11111-2222-4333-8444-555555555555';
    const manager = {
      sendRequest(method) {
        globalThis.__pinTest.methods.push(method);
        const config = globalThis.__pinTest.config;
        if (method === 'project/list') {
          if (config.failProjectList || config.failOfficialProjectList) {
            return Promise.reject(new Error('project list failed'));
          }
          return Promise.resolve({data: config.projects, nextCursor: null});
        }
        if (method === 'thread/read') {
          if (config.failThreadRead) return Promise.reject(new Error('thread read failed'));
          return Promise.resolve({thread: config.thread});
        }
        return Promise.resolve({});
      },
      dup() { return this; },
      [Symbol.dispose]() {},
    };
    const appServerManagers = {
      subscribe(hostId, callback) {
        queueMicrotask(() => callback({
          status: 'ready',
          directPortGeneration: generated,
          manager,
        }));
        return {unsubscribe() {}};
      },
    };
    globalThis.__pinTestModuleId = null;
    globalThis.__pinTestModuleFactory = null;
    if (${JSON.stringify(exposeAppServices)}) {
      globalThis.appServices = {appServerManagers};
    }
    if (${JSON.stringify(moduleRuntime)}) {
      const script = document.createElement('script');
      script.type = 'module';
      script.src = ${JSON.stringify(cdp.runtimeModuleURL)};
      document.head.append(script);
      globalThis.__pinTestModuleFactory = () => ({appServerManagers});
    }
    globalThis.__codexPlusSupervisorRelay = {
      async deliver() {
        globalThis.__pinTest.requests.push({method: 'relay/deliver'});
        throw new Error('unexpected delivery');
      },
    };
    globalThis.electronBridge = {
      async sendMessageFromView(message) {
        const request = message.request;
        const state = globalThis.__pinTest;
        state.requests.push({
          method: request.method,
          params: request.params,
        });
        const reply = (result, error) => {
          setTimeout(() => {
            window.dispatchEvent(new MessageEvent('message', {
              data: {
                type: 'mcp-response',
                hostId: 'local',
                message: error
                  ? {id: request.id, error: {message: error}}
                  : {id: request.id, result},
              },
            }));
          }, 0);
        };
        const config = state.config;
        if (request.method === 'project/list') {
          if (config.failProjectList) {
            reply(null, 'project list failed');
          } else {
            reply({data: config.projects, nextCursor: null});
          }
          return;
        }
        if (request.method === 'thread/read') {
          if (config.failThreadRead) {
            reply(null, 'thread read failed');
          } else if (config.threadReadDelayMs > 0) {
            setTimeout(() => {
              reply({thread: config.thread});
            }, config.threadReadDelayMs);
          } else {
            reply({thread: config.thread});
          }
          return;
        }
        reply(null, 'unsupported method: ' + request.method);
      },
    };
    for (const [key, value] of Object.entries(${JSON.stringify(initialStorage)})) {
      localStorage.setItem(key, value);
    }
    for (const method of ['getItem', 'setItem', 'removeItem', 'clear']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function(...args) {
        const key = args[0];
        if (!(this === sessionStorage && key === 'codex-plus.pin-board.window-id.v1') &&
            !(this === localStorage && key?.startsWith('codex-plus.pin-board.v1.window.'))) {
          globalThis.__pinTest.unexpectedStorage.push([method, key]);
        }
        return original.apply(this, args);
      };
    }
    return true;
  })()`);
  if (preloadWindows) {
    const prefix = `codex-plus.pin-board.v1.window.${projectData.id}:`;
    await cdp.evaluate(`(() => {
      const prefix = ${JSON.stringify(prefix)};
      const windows = ${JSON.stringify(preloadWindows)};
      for (const [id, record] of Object.entries(windows)) {
        localStorage.setItem(prefix + id, JSON.stringify(record));
      }
    })()`);
  }
  await cdp.evaluate(ADAPTER_RUNTIME);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = await cdp.evaluate(
      'globalThis.__codexPlusPinProjectBoard?.status?.()',
    );
    return status?.installed === true;
  });
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
}

async function state(cdp) {
  return cdp.evaluate('globalThis.__codexPlusPinProjectBoard.status()');
}

async function requests(cdp) {
  return cdp.evaluate('globalThis.__pinTest.requests');
}

async function setPinned(cdp, pinned) {
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(pinned))};
    globalThis.__pinTest.config.thread.section = ${
      pinned ? JSON.stringify(thread().section) : 'null'
    };
  })()`);
}

function dispatchRequests(list, method = 'relay/deliver') {
  return list.filter(request => request.method === method);
}

for (const previous of [false, true]) {
  test(`native pin changes only update observations (previous state: ${previous})`, async t => {
    const cdp = await launchRuntime(t);
    const initialStorage = previous ? {
      [LEGACY_KEY]: JSON.stringify({phase: 'sent'}),
      [LIFECYCLE_KEY]: JSON.stringify({phase: 'unknown', message: 'private-fixture'}),
    } : {};
    await installFixture(cdp, {initialStorage});
    for (const pinned of [true, false, true, false]) {
      await setPinned(cdp, pinned);
      await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
      const status = await state(cdp);
      assert.equal(status.projects[0].observation.pinned, pinned);
      assert.equal('dispatch' in status.projects[0], false);
      assert.equal(JSON.stringify(status).includes('private-fixture'), false);
    }
    await cdp.evaluate(RUNTIME);
    await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
    assert.equal((await state(cdp)).projects[0].observation.pinned, false);
    const evidence = await cdp.evaluate('globalThis.__pinTest');
    assert.deepEqual(evidence.unexpectedStorage, []);
    for (const method of [...evidence.methods, ...evidence.requests.map(r => r.method)]) {
      assert.ok(['project/list', 'thread/read'].includes(method), method);
    }
    const stored = await cdp.evaluate('({...localStorage})');
    for (const key of Object.keys(stored)) {
      if (key.startsWith('codex-plus.pin-board.v1.window.')) delete stored[key];
    }
    assert.deepEqual(stored, initialStorage);
  });
}

test('a fresh peer snapshot overrides stale observations', async t => {
  const cdp = await launchRuntime(t);
  const other = await openRuntimePage(t, cdp);
  await installFixture(other, {
    pinned: true,
    windowId: 'window-b',
  });
  await waitFor(async () =>
    (await other.evaluate(
      'globalThis.__codexPlusPinProjectBoard.status()',
    )).projects?.[0]?.phase === 'observed',
  );

  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
    windowId: 'window-a',
    resetStorage: false,
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  await cdp.evaluate('globalThis.__pinTest.requests.length = 0');

  const peerRecordKey =
    `codex-plus.pin-board.v1.window.${PROJECT_ID}:window-b`;
  await cdp.evaluate(`(() => {
    const key = ${JSON.stringify(peerRecordKey)};
    const value = JSON.parse(localStorage.getItem(key));
    value.pinned = false;
    value.evidence = 'canonical-unpinned';
    value.observedAt = Date.now();
    localStorage.setItem(key, JSON.stringify(value));
  })()`);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  assert.equal((await state(cdp)).projects[0].coverage.anyPinned, true);

  await other.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(false))};
    globalThis.__pinTest.config.thread.section = null;
  })()`);
  await other.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await wait(300);

  assert.equal((await state(cdp)).projects[0].coverage.allUnpinned, true);
  for (const page of [cdp, other]) {
    assert.equal(dispatchRequests(await requests(page)).length, 0);
  }
});

test('a known peer that stops answering keeps coverage unknown', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
    windowId: 'window-a',
    preloadWindows: {
      'missing-window': {
        windowId: 'missing-window',
        pinned: false,
        evidence: 'canonical-unpinned',
        observedAt: Date.now(),
      },
    },
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.coverage?.reason ===
      'peer-snapshot-timeout',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
});

test('a stale window keeps coverage partial', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
    preloadWindows: {
      'current-window': {
        windowId: 'current-window',
        pinned: false,
        evidence: 'canonical-unpinned',
        observedAt: Date.now(),
      },
      'stale-window': {
        windowId: 'stale-window',
        pinned: false,
        evidence: 'canonical-unpinned',
        observedAt: Date.now() - 60_000,
      },
    },
  });
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.coverage?.reason === 'stale-window',
  );
  const list = await requests(cdp);
  assert.equal(dispatchRequests(list).length, 0);
  const status = await state(cdp);
  assert.equal(status.projects[0].coverage.complete, false);
  assert.equal(status.projects[0].coverage.reason, 'stale-window');
});

test('a stale graceful leave does not block complete coverage', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
    preloadWindows: {
      'current-window': {
        windowId: 'current-window',
        pinned: false,
        evidence: 'canonical-unpinned',
        observedAt: Date.now(),
      },
      'closed-window': {
        windowId: 'closed-window',
        pinned: null,
        evidence: 'window-leaving',
        observedAt: Date.now() - 60_000,
      },
    },
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.phase === 'observed',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const status = await state(cdp);
  assert.equal(status.projects[0].coverage.complete, true);
  assert.equal(status.projects[0].coverage.reason, '');
});

test('a wrong thread ID is rejected even with the same title', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    threadData: thread({
      id: '01a23a76-0000-4000-8000-000000000000',
      name: '主管｜codex-plus',
    }),
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const status = await state(cdp);
  assert.equal(status.projects[0].phase, 'identity-mismatch');
  assert.equal(status.projects[0].error, 'thread-id-mismatch');
});

test('a missing registry record stays waiting and never guesses', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    projectData: project({metadata: {}}),
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 0);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  assert.equal((await state(cdp)).phase, 'waiting-for-registry');
});

test('unobserved windows cannot turn canonical Pinned into an unpinned observation', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    pinned: false,
    threadData: thread(),
    preloadWindows: {
      'current-window': {
        windowId: 'current-window',
        pinned: false,
        evidence: 'canonical-unpinned',
        observedAt: Date.now(),
      },
    },
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const status = await state(cdp);
  assert.equal(status.projects[0].observation.pinned, null);
  assert.equal(status.projects[0].coverage.complete, false);
});

test('a collapsed Pinned section is unknown', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    pinned: true,
    collapsed: true,
    threadData: thread({section: null}),
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const status = await state(cdp);
  assert.equal(status.projects[0].observation.evidence,
    'pinned-section-collapsed');
  assert.equal(status.projects[0].coverage.complete, false);
});

test('duplicate repository, heartbeat or Project registration fails closed', async t => {
  const cdp = await launchRuntime(t);
  const second = project({
    id: '01a1bf6d-8434-7b71-ba1d-ab9953caa5f1',
    name: 'codex-plus-second',
    metadata: metadata({
      managerThreadId:
        '01a23a76-7603-7041-90de-8e31b94dfe15',
      registry_source:
        'https://github.com/felixlark/codex-plus/issues/91',
    }),
    roots: [{path: '/Users/longbiao/Projects/codex-plus-second'}],
  });
  await installFixture(cdp, {projects: [project(), second]});
  await waitFor(async () => (await state(cdp)).invalid.length > 0);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const status = await state(cdp);
  assert.equal(status.phase, 'registry-incomplete');
  assert.ok(
    status.invalid.some(item =>
      item.error === 'registry_duplicate_identity' &&
      item.conflicts.includes('repository') &&
      item.conflicts.includes('heartbeat')
    ),
  );
});

test('project/list and thread/read failures stay unknown', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {failProjectList: true});
  await waitFor(async () => (await state(cdp)).phase === 'api-error');
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);

  await cdp.evaluate('globalThis.__pinTest.config.failProjectList = false');
  await cdp.evaluate('globalThis.__pinTest.config.failThreadRead = true');
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.phase === 'identity-unknown',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const record = JSON.parse(await cdp.evaluate(`localStorage.getItem(
    'codex-plus.pin-board.v1.window.${PROJECT_ID}:current-window'
  )`));
  assert.equal(record.pinned, null);
  assert.equal(record.evidence, 'thread-read-failed');
});

test('a failed project/list overwrites the window with registry unknown', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    projectData: project(),
    preloadWindows: {
      'other-window': {
        windowId: 'other-window',
        pinned: false,
        evidence: 'canonical-unpinned',
        observedAt: Date.now(),
      },
    },
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.phase === 'observed',
  );
  await cdp.evaluate('globalThis.__pinTest.config.failOfficialProjectList = true');
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () => {
    const result = await state(cdp);
    return result.projects?.[0]?.error?.includes('project list failed') ||
      result.error?.includes('project list failed');
  });
  const record = JSON.parse(await cdp.evaluate(`localStorage.getItem(
    'codex-plus.pin-board.v1.window.${PROJECT_ID}:current-window'
  )`));
  assert.equal(record.pinned, null);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
});

test('a thread that is not ready has no observation', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    threadData: thread({canAcceptDirectInput: false}),
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  assert.equal(
    (await state(cdp)).projects[0].error,
    'thread-not-ready',
  );
});

test('a notLoaded Pinned thread stays unknown', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    threadData: thread({
      status: {type: 'notLoaded', activeFlags: []},
      canAcceptDirectInput: null,
    }),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.error === 'thread-not-ready',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
});

test('dispose records the window as leaving instead of unpinned', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.phase === 'observed',
  );
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  const record = JSON.parse(await cdp.evaluate(`localStorage.getItem(
    'codex-plus.pin-board.v1.window.${PROJECT_ID}:current-window'
  )`));
  assert.equal(record.pinned, null);
  assert.equal(record.evidence, 'window-leaving');
});

test('cwd and repository mismatches never dispatch', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    threadData: thread({cwd: '/Users/longbiao/Projects/not-codex-plus'}),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.error === 'thread-cwd-mismatch',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);

  await cdp.evaluate(
    'globalThis.__pinTest.config.thread.cwd = ' +
      JSON.stringify(ROOT),
  );
  await cdp.evaluate(
    'globalThis.__pinTest.config.thread.gitInfo.originUrl = ' +
      JSON.stringify('git@github.com:felixlark/not-codex-plus.git'),
  );
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.error === 'thread-repository-mismatch',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
});

test('duplicate Project references fail closed', async t => {
  const cdp = await launchRuntime(t);
  const sharedProject = 'smart-shadow#999';
  const second = project({
    id: '01a1bf6d-8434-7b71-ba1d-ab9953caa5f1',
    name: 'codex-plus-second',
    metadata: metadata({
      managerThreadId:
        '01a23a76-7603-7041-90de-8e31b94dfe15',
      repository: 'felixlark/codex-plus-second',
      registry_source:
        'https://github.com/felixlark/codex-plus-second/issues/1',
      heartbeat: {automationId: 'codex-plus-second', rrule: 'FREQ=HOURLY;BYMINUTE=0,30;BYSECOND=0'},
      githubProject: sharedProject,
    }),
    roots: [{path: '/Users/longbiao/Projects/codex-plus-second'}],
  });
  await installFixture(cdp, {
    projects: [
      project({
        metadata: metadata({
          githubProject: sharedProject,
        }),
      }),
      second,
    ],
  });
  await waitFor(async () => (await state(cdp)).invalid.length > 0);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  assert.ok(
    (await state(cdp)).invalid.some(item =>
      item.error === 'registry_duplicate_identity' &&
      item.conflicts.includes('github_project')
    ),
  );
});

test('a project Issue from another repository is rejected', async t => {
  const cdp = await launchRuntime(t);
  const data = metadata({
    projectIssue:
      'https://github.com/felixlark/not-codex-plus/issues/1',
  });
  await installFixture(cdp, {
    projectData: project({metadata: data}),
  });
  await waitFor(async () => (await state(cdp)).invalid.length > 0);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  assert.ok(
    (await state(cdp)).invalid.some(item =>
      item.missing.includes('projectIssue')
    ),
  );
});

test('registry source must be a same-repo Issue without projectIssue', async t => {
  const cdp = await launchRuntime(t);
  for (const registrySource of [
    'https://github.com/felixlark/other/issues/1',
    'https://example.com/registry',
  ]) {
    await installFixture(cdp, {
      projectData: project({
        metadata: metadata({
          registry_source: registrySource,
        }),
      }),
    });
    await waitFor(async () => (await state(cdp)).invalid.length > 0);
    assert.equal(dispatchRequests(await requests(cdp)).length, 0);
    assert.ok(
      (await state(cdp)).invalid.some(item =>
        item.missing.includes('registry_source')
      ),
    );
  }
});

test('mcp-request failure resolves app services from module runtime and observes the registered thread', async t => {
  const cdp = await launchRuntime(t);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(true, false))};
    sessionStorage.setItem('codex-plus.pin-board.window-id.v1', 'current-window');
    globalThis.__pinTest = {requests: [], officialMessages: []};
    globalThis.electronBridge = {sendMessageFromView: async () => {
      throw new Error('"mcp-request" is not implemented in Electron');
    }};
    const generated = '11111111-2222-4333-8444-555555555555';
    const manager = {
      sendRequest(method, params) {
        globalThis.__pinTest.officialMessages.push({method, params});
        return Promise.resolve({
          data: [{
            id: ${JSON.stringify(PROJECT_ID)},
            name: 'codex-plus',
            roots: [{path: ${JSON.stringify(ROOT)}}],
            metadata: {
              codex_plus_supervisor_thread_id: ${JSON.stringify(THREAD_ID)},
              codex_plus_repository: ${JSON.stringify(REPOSITORY)},
              codex_plus_github_project: 'smart-shadow#15',
              codex_plus_github_project_owner: 'smart-shadow',
              codex_plus_project_issue: 'https://github.com/felixlark/codex-plus/issues/91',
              codex_plus_heartbeat_automation_id: 'codex-plus',
              codex_plus_heartbeat_rrule: 'FREQ=HOURLY;BYMINUTE=0,30;BYSECOND=0',
              codex_plus_registry_source: 'https://github.com/felixlark/codex-plus/issues/91',
              codex_plus_manual_hold: 'false',
            },
          }],
          nextCursor: null,
        });
      },
      dup() { return this; },
      [Symbol.dispose]() {},
    };
    const appServerManagers = {
      subscribe(hostId, callback) {
        globalThis.__pinTest.officialMessages.push({type: 'subscribe', hostId});
        queueMicrotask(() => callback({
          status: 'ready',
          directPortGeneration: generated,
          manager,
        }));
        return {unsubscribe() {}};
      },
    };
    globalThis.__pinTestGlobals = {
      direct: globalThis.appServices ?? null,
      injected: globalThis.__codexPlusAppServices ?? null,
    };
    const script = document.createElement('script');
    script.type = 'module';
    script.src = ${JSON.stringify(cdp.runtimeModuleURL)};
    globalThis.__pinTestModuleFactory = () => ({appServerManagers});
    document.head.append(script);
    globalThis.__codexPlusOfficialThread = {
      id: ${JSON.stringify(THREAD_ID)},
      cwd: ${JSON.stringify(ROOT)},
      gitInfo: {originUrl: 'git@github.com:felixlark/codex-plus.git'},
      section: {name: 'Pinned', id: 'pinned-section', appearance: null},
      status: {type: 'idle'},
      canAcceptDirectInput: true,
    };
    globalThis.__codexPlusSupervisorRelay = {
      async deliver() {
        globalThis.__pinTest.requests.push({method: 'relay/deliver'});
        throw new Error('unexpected delivery');
      },
    };
    return true;
  })()`);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  await new Promise(resolve => setTimeout(resolve, 500));
  const evidence = await cdp.evaluate(`(() => ({
    messages: globalThis.__pinTest.officialMessages,
    deliveries: globalThis.__pinTest.requests.map(item => item.method),
    globals: globalThis.__pinTestGlobals ?? {appServices: null, injected: null},
    directGlobal: globalThis.appServices ?? null,
    injectedGlobal: globalThis.__codexPlusAppServices ?? null,
    moduleId: globalThis.__pinTestModuleId ?? null,
    adapter: globalThis.__codexPlusAppServerAdapter.status(),
  }))()`);
  assert.deepEqual(evidence.messages[0], {type: 'subscribe', hostId: 'local'});
  assert.equal(evidence.messages[1]?.method, 'project/list');
  assert.equal(evidence.adapter.generation, '11111111-2222-4333-8444-555555555555');
  assert.deepEqual(evidence.deliveries, []);
  assert.equal(evidence.directGlobal, null);
  assert.equal(evidence.injectedGlobal, null);
  assert.equal(evidence.moduleId, 'GaA7');
  assert.equal((await state(cdp)).projects[0].observation.pinned, true);
});

test('registry source alone binds the supervisor and module runtime is required', async t => {
  const cdp = await launchRuntime(t);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(true, false))};
    sessionStorage.setItem('codex-plus.pin-board.window-id.v1', 'current-window');
    globalThis.__pinTest = {requests: [], officialMessages: []};
    globalThis.electronBridge = {sendMessageFromView: async () => {
      throw new Error('"mcp-request" is not implemented in Electron');
    }};
    const manager = {
      sendRequest(method) {
        globalThis.__pinTest.officialMessages.push({method});
        return Promise.resolve({
          data: [{
            id: ${JSON.stringify(PROJECT_ID)},
            name: 'codex-plus',
            roots: [{path: ${JSON.stringify(ROOT)}}],
            metadata: {
              codex_plus_supervisor_thread_id: ${JSON.stringify(THREAD_ID)},
              codex_plus_repository: ${JSON.stringify(REPOSITORY)},
              codex_plus_github_project: 'smart-shadow#15',
              codex_plus_github_project_owner: 'smart-shadow',
              codex_plus_heartbeat_automation_id: 'codex-plus',
              codex_plus_heartbeat_rrule: 'FREQ=HOURLY;BYMINUTE=0,30;BYSECOND=0',
              codex_plus_registry_source: 'https://github.com/felixlark/codex-plus/issues/91',
              codex_plus_manual_hold: 'false',
            },
          }],
          nextCursor: null,
        });
      },
      dup() { return this; },
      [Symbol.dispose]() {},
    };
    const appServerManagers = {
      subscribe(hostId, callback) {
        queueMicrotask(() => callback({
          status: 'ready',
          directPortGeneration: '22222222-2222-4333-8444-555555555555',
          manager,
        }));
        return {unsubscribe() {}};
      },
    };
    const script = document.createElement('script');
    script.type = 'module';
    script.src = ${JSON.stringify(cdp.runtimeModuleURL)};
    globalThis.__pinTestModuleFactory = () => ({appServerManagers});
    document.head.append(script);
    globalThis.__codexPlusOfficialThread = {
      id: ${JSON.stringify(THREAD_ID)},
      cwd: ${JSON.stringify(ROOT)},
      gitInfo: {originUrl: 'git@github.com:felixlark/codex-plus.git'},
      section: {name: 'Pinned', id: 'pinned-section', appearance: null},
      status: {type: 'idle'},
      canAcceptDirectInput: true,
    };
    globalThis.__codexPlusSupervisorRelay = {
      async deliver() {
        globalThis.__pinTest.requests.push({method: 'relay/deliver'});
        throw new Error('unexpected delivery');
      },
    };
    return true;
  })()`);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  assert.equal((await state(cdp)).projects[0].observation.pinned, true);
  assert.deepEqual(await requests(cdp), []);
  assert.equal(
    await cdp.evaluate('globalThis.__pinTestModuleId'),
    'GaA7',
  );
});

test('without a real module runtime or globals the adapter fails closed', async t => {
  const cdp = await launchRuntime(t);
  await cdp.evaluate('document.body.innerHTML = ""');
  await cdp.evaluate(ADAPTER_RUNTIME);
  const result = await cdp.evaluate(`globalThis.__codexPlusAppServerAdapter
    .request('project/list', {})
    .then(value => ({ok: true, value}))
    .catch(error => ({ok: false, error: error.message}))`);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'app_server_manager_unavailable');
});
