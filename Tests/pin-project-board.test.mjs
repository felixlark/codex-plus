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
const ROOT = '/Users/longbiao/Projects/codex-plus';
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
  failTurnStart = false,
  throwRelay = false,
  failThreadRead = false,
  threadReadDelayMs = 0,
  suppressReadback = false,
  failDispatchWriteAt = [],
  failDispatchPhase = '',
  windowId = 'current-window',
  preloadWindows = null,
  resetStorage = true,
  officialMetadata = null,
  failOfficialProjectList = false,
  relayError = '',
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
      relayPayloads: {},
      dispatchWrites: 0,
      stateWrites: 0,
      config: ${JSON.stringify({
        projects: projects ?? [projectData],
        thread: threadData,
        failProjectList,
        failTurnStart,
        throwRelay,
        failThreadRead,
        threadReadDelayMs,
        suppressReadback,
        failDispatchWriteAt,
        failDispatchPhase,
        relayError,
        failOfficialProjectList,
      })},
    };
    const generated = 'ccc11111-2222-4333-8444-555555555555';
    const manager = {
      sendRequest(method) {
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
      async deliver(payload) {
        const state = globalThis.__pinTest;
        const previousMessage =
          state.relayPayloads[payload.idempotencyKey];
        if (
          previousMessage !== undefined &&
          previousMessage !== payload.message
        ) {
          return {
            status: 'blocked',
            error: 'idempotency_conflict',
            receipt: null,
          };
        }
        state.relayPayloads[payload.idempotencyKey] = payload.message;
        state.requests.push({
          method: 'relay/deliver',
          params: {
            ...payload,
            clientUserMessageId: payload.idempotencyKey,
            input: [{type: 'text', text: payload.message}],
          },
        });
        if (state.config.throwRelay) {
          throw new Error('relay transport failed');
        }
        if (state.config.relayError) {
          return {
            status: 'unknown',
            error: state.config.relayError,
            receipt: null,
          };
        }
        if (state.config.failTurnStart) {
          return {
            status: 'blocked',
            error: 'fake relay failure',
            receipt: null,
          };
        }
        if (state.config.suppressReadback) {
          return {
            status: 'unknown',
            error: 'message_readback_unconfirmed',
            receipt: {messageReadback: false},
          };
        }
        return {
          status: 'delivered',
          error: '',
          receipt: {
            kind: 'managed-page-cdp-ui',
            messageReadback: true,
            marker: '[[codex-plus-supervisor-relay/test]]',
          },
        };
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
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      const state = globalThis.__pinTest;
      const keyText = String(key);
      const legacy =
        keyText.startsWith('codex-plus.pin-board.v1.dispatch.');
      const lifecycle =
        keyText.startsWith('codex-plus.pin-board.v2.state.');
      if (legacy || lifecycle) {
        const counter = legacy ? 'dispatchWrites' : 'stateWrites';
        const next = state[counter] + 1;
        state[counter] = next;
        let phase = '';
        try {
          phase = JSON.parse(value).phase ?? '';
        } catch {}
        if (
          state.config.failDispatchPhase &&
          phase === state.config.failDispatchPhase
        ) {
          throw new DOMException('dispatch ledger write failed', 'QuotaExceededError');
        }
        if (state.config.failDispatchWriteAt.includes(next)) {
          throw new DOMException('dispatch ledger write failed', 'QuotaExceededError');
        }
      }
      return originalSetItem.call(this, key, value);
    };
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

function taskFromRequest(request) {
  const text = request.params?.input?.[0]?.text ?? '';
  const match = /```json\n([\s\S]*?)\n```/u.exec(text);
  assert.ok(match, 'structured task JSON is present');
  return JSON.parse(match[1]);
}

function dispatchRequests(list, method = 'relay/deliver') {
  return list.filter(request => request.method === method);
}

function taskRequests(list) {
  return dispatchRequests(list).map(taskFromRequest);
}

test('Pin sends one structured task and duplicate refresh does not resend', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );

  let list = await requests(cdp);
  let starts = dispatchRequests(list);
  assert.equal(starts.length, 1);
  const task = taskFromRequest(starts[0]);
  assert.equal(task.schema, 'codex-plus.project-pin-board/v1');
  assert.equal(task.transport, 'managed-page-cdp-ui');
  assert.equal(task.action, 'pin');
  assert.equal(task.projectGroupID, PROJECT_ID);
  assert.equal(task.supervisorThreadID, THREAD_ID);
  assert.equal(task.repository, REPOSITORY);
  assert.equal(task.githubProject.reference, null);
  assert.equal(task.githubProject.absenceConfirmed, true);
  assert.equal(task.githubProject.owner, 'smart-shadow');
  assert.equal(task.heartbeat.automationID, 'codex-plus');
  assert.equal(task.heartbeat.desiredState, 'ACTIVE');
  assert.equal(task.heartbeat.manualHold, 'false');
  assert.equal(task.heartbeat.resumeAllowed, true);
  assert.equal(task.heartbeat.createAllowed, false);
  assert.equal(task.requestedDesiredState, 'ACTIVE');
  assert.equal(task.boardDesiredState, 'CREATE_OR_REUSE');
  assert.equal(task.projectIssue.mode, 'create-or-reuse');
  assert.equal(
    task.registryWriteback.projectKey,
    'githubProject',
  );
  assert.equal(
    task.registryWriteback.projectIssueKey,
    'projectIssue',
  );
  assert.equal(
    task.registryWriteback.heartbeatAutomationIDKey,
    'heartbeat.automationId',
  );
  assert.equal(task.coverageScope, 'registered-runtime-windows');
  assert.equal(task.execution.mode, 'direct-or-single-specialist');
  assert.equal(task.coverage, 'complete');
  assert.match(task.factRevision, /^sha256:[0-9a-f]{64}$/u);
  assert.match(task.idempotencyKey, /^cp-pin-v2:[0-9a-f]{64}$/u);
  assert.equal(task.lifecycle.generation, 1);
  assert.equal(task.lifecycle.transitionID, 'g1');
  assert.equal(
    starts[0].params.clientUserMessageId,
    task.idempotencyKey,
  );
  assert.equal(
    starts[0].params.issueURL,
    metadata().registry_source,
  );
  assert.equal(starts[0].params.targetThreadID, THREAD_ID);
  assert.equal(starts[0].params.targetProjectGroupID, PROJECT_ID);
  assert.equal(starts[0].params.expectedCWD, ROOT);
  assert.equal(starts[0].params.expectedRepository, REPOSITORY);

  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  list = await requests(cdp);
  assert.equal(dispatchRequests(list).length, 1);
});

test('reload keeps the same dispatch key and does not resend', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const before = await requests(cdp);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await waitFor(async () => {
    const value = await state(cdp);
    return value.installed === true;
  });
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const after = await requests(cdp);
  assert.equal(
    dispatchRequests(after).length,
    dispatchRequests(before).length,
  );
  assert.equal(
    dispatchRequests(after)[0].params.clientUserMessageId,
    dispatchRequests(before)[0].params.clientUserMessageId,
  );
});

test('Pin, Unpin, Pin and Unpin each dispatch a new lifecycle key', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  const actions = ['pin', 'unpin', 'pin', 'unpin'];
  for (let index = 0; index < actions.length; index += 1) {
    if (index > 0) {
      await setPinned(cdp, actions[index] === 'pin');
      await cdp.evaluate(
        'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
      );
    }
    const wanted = index + 1;
    await waitFor(async () =>
      dispatchRequests(await requests(cdp)).length === wanted &&
      (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
    );
    const result = await state(cdp);
    assert.equal(result.projects[0].dispatch.error, '');
    assert.equal(result.projects[0].dispatch.generation, wanted);
  }

  const starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 4);
  const tasks = starts.map(taskFromRequest);
  assert.deepEqual(tasks.map(task => task.action), actions);
  assert.deepEqual(
    tasks.map(task => task.lifecycle.generation),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    tasks.map(task => task.lifecycle.transitionID),
    ['g1', 'g2', 'g3', 'g4'],
  );
  assert.equal(new Set(tasks.map(task => task.idempotencyKey)).size, 4);
  assert.ok(tasks.every(task =>
    /^cp-pin-v2:[0-9a-f]{64}$/u.test(task.idempotencyKey)
  ));

  const lifecycle = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(LIFECYCLE_KEY)}
  ))`);
  assert.equal(lifecycle.generation, 4);
  assert.equal(lifecycle.action, 'unpin');
  assert.deepEqual(lifecycle.history.map(item => item.action), [
    'pin',
    'unpin',
    'pin',
  ]);
  assert.deepEqual(lifecycle.history.map(item => item.generation), [1, 2, 3]);
  assert.deepEqual(
    lifecycle.history.map(item => item.key),
    tasks.slice(0, 3).map(task => task.idempotencyKey),
  );
});

test('same lifecycle state reuses the exact key and payload', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const first = dispatchRequests(await requests(cdp));
  assert.ok(first.length >= 1);
  const key = first[0].params.clientUserMessageId;
  const message = first[0].params.input[0].text;
  const task = taskFromRequest(first[0]);

  await wait(120);
  for (let index = 0; index < 3; index += 1) {
    await cdp.evaluate(
      'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
    );
  }
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await waitFor(async () => (await state(cdp)).installed === true);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await wait(150);

  const after = dispatchRequests(await requests(cdp));
  assert.equal(after.length, 1);
  assert.equal(after[0].params.clientUserMessageId, key);
  assert.equal(after[0].params.input[0].text, message);
  const lifecycle = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(LIFECYCLE_KEY)}
  ))`);
  assert.equal(lifecycle.key, key);
  assert.equal(lifecycle.generation, 1);
  assert.equal(lifecycle.message, message);
  assert.equal(lifecycle.task.observedAt, task.observedAt);
});

test('a delivered v1 dispatch is adopted without a new send', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const [first] = dispatchRequests(await requests(cdp));
  const original = first.params.input[0].text;
  const v1Key = `cp-pin-v1:${'1'.repeat(64)}`;
  const adopted = {...taskFromRequest(first), idempotencyKey: v1Key};
  const v1Message = original.replace(
    /```json\n[\s\S]*?\n```/u,
    `\`\`\`json\n${JSON.stringify(adopted, null, 2)}\n\`\`\``,
  );

  await cdp.evaluate(`(() => {
    localStorage.setItem(
      ${JSON.stringify(LEGACY_KEY)},
      JSON.stringify({
        key: ${JSON.stringify(v1Key)},
        action: 'pin',
        phase: 'sent',
        at: Date.now(),
        message: ${JSON.stringify(v1Message)},
        receipt: {
          kind: 'managed-page-cdp-ui',
          id: ${JSON.stringify(first.params.clientUserMessageId)},
          messageReadback: true,
        },
        error: '',
      })
    );
    localStorage.removeItem(${JSON.stringify(LIFECYCLE_KEY)});
    globalThis.__pinTest.requests = [];
    globalThis.__pinTest.dispatchWrites = 0;
    globalThis.__pinTest.stateWrites = 0;
  })()`);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );

  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const result = await state(cdp);
  assert.equal(result.projects[0].dispatch.idempotencyKey, v1Key);
  assert.equal(result.projects[0].dispatch.generation, 1);
  assert.equal(await cdp.evaluate('globalThis.__pinTest.dispatchWrites'), 0);
  const storedLegacy = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(LEGACY_KEY)}
  ))`);
  assert.equal(storedLegacy.message, v1Message);
  assert.equal(storedLegacy.phase, 'sent');
  const lifecycle = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(LIFECYCLE_KEY)}
  ))`);
  assert.equal(lifecycle.key, v1Key);
  assert.equal(lifecycle.phase, 'sent');
  assert.equal(lifecycle.receipt.messageReadback, true);
  assert.equal(lifecycle.migratedFromV1.key, v1Key);
  assert.equal(lifecycle.migratedFromV1.phase, 'sent');
});

test('a real non-empty v2 lifecycle migrates to v3 before the next Pin or Unpin', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const [first] = dispatchRequests(await requests(cdp));
  const original = first.params.input[0].text;
  const migratedBefore = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(LIFECYCLE_KEY)}))`);
  assert.equal(migratedBefore.schema, 'codex-plus.pin-board.v3');
  const v2 = {...migratedBefore, schema: 'codex-plus.pin-board.v2'};
  delete v2.migratedFromV2;
  assert.equal(v2.phase, 'sent');
  await cdp.evaluate(`(() => {
    localStorage.setItem(${JSON.stringify(LIFECYCLE_KEY)}, JSON.stringify(${JSON.stringify(v2)}));
    globalThis.__pinTest.requests = [];
    globalThis.__pinTest.stateWrites = 0;
  })()`);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  const migrated = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(LIFECYCLE_KEY)}))`);
  assert.equal(migrated.schema, 'codex-plus.pin-board.v3');
  assert.equal(migrated.generation, v2.generation);
  assert.equal(migrated.key, v2.key);
  assert.equal(migrated.phase, v2.phase);
  assert.deepEqual(migrated.receipt, v2.receipt);
  assert.equal(migrated.message, v2.message);
  assert.deepEqual(migrated.task, v2.task);
  assert.deepEqual(migrated.history, v2.history);
  assert.equal(migrated.migratedFromV2.key, v2.key);
  assert.equal(migrated.migratedFromV2.phase, v2.phase);
  assert.equal(await cdp.evaluate('globalThis.__pinTest.stateWrites'), 1);
  await setPinned(cdp, false);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.action === 'unpin',
  );
  const afterUnpin = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(LIFECYCLE_KEY)}))`);
  assert.equal(afterUnpin.schema, 'codex-plus.pin-board.v3');
  assert.equal(afterUnpin.generation, v2.generation + 1);
  assert.equal(afterUnpin.action, 'unpin');
  assert.ok(afterUnpin.history.some(item => item.generation === v2.generation));

  const staleWindowKey = `codex-plus.pin-board.v1.window.${PROJECT_ID}:6c82adb9-80f4-43b4-9d0d-fa7ef5df25c0`;
  await cdp.evaluate(`localStorage.setItem(${JSON.stringify(staleWindowKey)}, JSON.stringify({
    windowId: '6c82adb9-80f4-43b4-9d0d-fa7ef5df25c0',
    projectGroupID: ${JSON.stringify(PROJECT_ID)},
    pinned: null,
    evidence: 'thread-read-failed',
    observedAt: Date.now() - 60_000,
    pageVisible: true
  }))`);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  await waitFor(async () =>
    (await state(cdp)).projects[0].coverage.reason === 'stale-window',
  );
  const stale = await cdp.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(staleWindowKey)}))`);
  assert.equal(stale.evidence, 'thread-read-failed');
  assert.ok((await state(cdp)).projects[0].dispatch === null);
});

test('a conflicting v1 failure keeps its record and retries under a new key', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const [first] = dispatchRequests(await requests(cdp));
  const v1Key = `cp-pin-v1:${'2'.repeat(64)}`;
  const legacy = {
    key: v1Key,
    action: 'pin',
    phase: 'failed',
    at: Date.now(),
    message: 'stale conflicting payload',
    receipt: null,
    error: 'idempotency_conflict',
  };
  await cdp.evaluate(`(() => {
    localStorage.setItem(
      ${JSON.stringify(LEGACY_KEY)},
      ${JSON.stringify(JSON.stringify(legacy))}
    );
    localStorage.removeItem(${JSON.stringify(LIFECYCLE_KEY)});
    globalThis.__pinTest.requests = [];
    globalThis.__pinTest.dispatchWrites = 0;
    globalThis.__pinTest.stateWrites = 0;
  })()`);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    dispatchRequests(await requests(cdp)).length === 1 &&
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );

  const [retry] = dispatchRequests(await requests(cdp));
  const retryTask = taskFromRequest(retry);
  assert.notEqual(retryTask.idempotencyKey, v1Key);
  assert.match(retryTask.idempotencyKey, /^cp-pin-v2:[0-9a-f]{64}$/u);
  assert.equal(retryTask.lifecycle.generation, 2);
  assert.equal(first.params.clientUserMessageId === retryTask.idempotencyKey,
    false);
  const storedLegacy = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(LEGACY_KEY)}
  ))`);
  assert.deepEqual(storedLegacy, legacy);
  const lifecycle = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(LIFECYCLE_KEY)}
  ))`);
  assert.equal(lifecycle.generation, 2);
  assert.equal(lifecycle.key, retryTask.idempotencyKey);
  assert.equal(lifecycle.migratedFromV1.key, v1Key);
  assert.equal(lifecycle.migratedFromV1.error, 'idempotency_conflict');
  assert.deepEqual(lifecycle.history.map(item => item.generation), [1]);
  assert.equal(lifecycle.history[0].key, v1Key);
  assert.equal(lifecycle.history[0].phase, 'failed');
  assert.equal(lifecycle.history[0].error, 'idempotency_conflict');
});

test('a fresh peer snapshot overrides a stale false and pause runs once', async t => {
  const cdp = await launchRuntime(t);
  const other = await openRuntimePage(t, cdp);
  await installFixture(other, {
    pinned: true,
    windowId: 'window-b',
  });
  await waitFor(async () =>
    (await other.evaluate(
      'globalThis.__codexPlusPinProjectBoard.status()',
    )).projects?.[0]?.dispatch?.phase === 'sent',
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
  assert.equal(
    taskRequests(await requests(cdp)).some(task => task.action === 'unpin'),
    false,
  );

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

  const unpins = [
    ...taskRequests(await requests(cdp)),
    ...taskRequests(await other.evaluate('globalThis.__pinTest.requests')),
  ].filter(task => task.action === 'unpin');
  assert.equal(unpins.length, 1);
});

test('a known peer that stops answering keeps pause unknown', async t => {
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
  assert.equal(
    taskRequests(await requests(cdp)).some(task => task.action === 'unpin'),
    false,
  );
});

test('a stale window keeps coverage partial and blocks pause', async t => {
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

test('a stale graceful leave does not block an otherwise complete pause', async t => {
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
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 1);
  const task = taskFromRequest(starts[0]);
  assert.equal(task.action, 'unpin');
  assert.equal(task.heartbeatOnly, true);
  const status = await state(cdp);
  assert.equal(status.projects[0].coverage.complete, true);
  assert.equal(status.projects[0].coverage.reason, '');
});

test('manual_hold true keeps heartbeat paused on Pin', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    projectData: project({
      metadata: metadata({
        manual_hold: 'true',
        manual_hold_reason: '用户手工暂停',
        manual_hold_at: '2026-12-09T12:00:00.000Z',
        manual_hold_actor: 'felixlark',
      }),
    }),
  });
  await waitFor(async () => (await requests(cdp)).length > 0);
  const starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 1);
  const task = taskFromRequest(starts[0]);
  assert.equal(task.action, 'pin');
  assert.equal(task.heartbeat.desiredState, 'PAUSED');
  assert.equal(task.heartbeat.manualHold, 'true');
  assert.equal(task.heartbeat.resumeAllowed, false);
  assert.equal(task.requestedDesiredState, 'PAUSED');
});

test('unknown manual_hold fails closed with no dispatch', async t => {
  const cdp = await launchRuntime(t);
  const data = metadata();
  delete data.manual_hold;
  await installFixture(cdp, {
    projectData: project({metadata: data}),
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  const list = await requests(cdp);
  assert.equal(dispatchRequests(list).length, 0);
  const status = await state(cdp);
  assert.equal(status.projects[0].phase, 'blocked');
  assert.equal(status.projects[0].dispatch.error, 'manual_hold_unknown');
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

test('a failed send retries with the same idempotency key', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {failTurnStart: true});
  await waitFor(async () => (await state(cdp)).projects?.length === 1);
  let list = await requests(cdp);
  assert.ok(dispatchRequests(list).length >= 1);
  const firstKey = dispatchRequests(list)[0].params.clientUserMessageId;
  const firstMessage = dispatchRequests(list)[0].params.input[0].text;
  assert.equal(
    (await state(cdp)).projects[0].dispatch.phase,
    'failed',
  );

  await cdp.evaluate('globalThis.__pinTest.config.failTurnStart = false');
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  list = await requests(cdp);
  const starts = dispatchRequests(list);
  assert.ok(starts.length >= 2);
  assert.ok(starts.every(
    request => request.params.clientUserMessageId === firstKey,
  ));
  assert.ok(starts.every(
    request => request.params.input[0].text === firstMessage,
  ));
});

test('a relay unknown retry reuses the same payload', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {suppressReadback: true});
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'unknown',
  );
  let starts = dispatchRequests(await requests(cdp));
  assert.ok(starts.length >= 1);
  const key = starts[0].params.clientUserMessageId;
  const message = starts[0].params.input[0].text;
  const beforeRetry = starts.length;

  await cdp.evaluate('globalThis.__pinTest.config.suppressReadback = false');
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  starts = dispatchRequests(await requests(cdp));
  assert.ok(starts.length > beforeRetry);
  assert.ok(starts.every(request =>
    request.params.clientUserMessageId === key
  ));
  assert.ok(starts.every(request =>
    request.params.input[0].text === message
  ));
  assert.equal((await state(cdp)).projects[0].dispatch.error, '');
});

test('a thrown relay retry reuses the original task body', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {throwRelay: true});
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'failed',
  );
  let starts = dispatchRequests(await requests(cdp));
  assert.ok(starts.length >= 1);
  const key = starts[0].params.clientUserMessageId;
  const body = starts[0].params.input[0].text;
  const beforeRetry = starts.length;
  const stored = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    ${JSON.stringify(`codex-plus.pin-board.v2.state.${PROJECT_ID}`)}
  ))`);
  assert.equal(stored.message, body);
  assert.equal(stored.key, key);
  assert.equal(stored.generation, 1);
  assert.notEqual(stored.message, 'relay transport failed');

  await cdp.evaluate('globalThis.__pinTest.config.throwRelay = false');
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await waitFor(async () => (await state(cdp)).installed === true);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  starts = dispatchRequests(await requests(cdp));
  assert.ok(starts.length > beforeRetry);
  assert.ok(starts.every(request =>
    request.params.clientUserMessageId === key
  ));
  assert.ok(starts.every(request =>
    request.params.input[0].text === body
  ));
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

test('unobserved windows cannot turn canonical Pinned into a pause', async t => {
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

test('a collapsed Pinned section is unknown and does not pause', async t => {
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
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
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
  assert.equal(dispatchRequests(await requests(cdp)).length, 1);
});

test('thread-not-ready is rejected before dispatch', async t => {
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

test('a notLoaded Pinned supervisor is rejected before relay', async t => {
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
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  const record = JSON.parse(await cdp.evaluate(`localStorage.getItem(
    'codex-plus.pin-board.v1.window.${PROJECT_ID}:current-window'
  )`));
  assert.equal(record.pinned, null);
  assert.equal(record.evidence, 'window-leaving');
});

test('a registry rrule allows one heartbeat creation but never on Unpin', async t => {
  const cdp = await launchRuntime(t);
  const data = metadata();
  delete data.heartbeat.automationId;
  data.heartbeat.rrule =
    'FREQ=HOURLY;BYMINUTE=0,30;BYSECOND=0';
  await installFixture(cdp, {
    projectData: project({metadata: data}),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  let starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 1);
  const pin = taskFromRequest(starts[0]);
  assert.equal(pin.heartbeat.automationID, null);
  assert.equal(pin.heartbeat.rrule, data.heartbeat.rrule);
  assert.equal(pin.heartbeat.createAllowed, true);
  assert.equal(pin.heartbeat.desiredState, 'ACTIVE');

  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(false))};
    globalThis.__pinTest.config.thread.section = null;
  })()`);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () => dispatchRequests(await requests(cdp)).length === 2);
  starts = dispatchRequests(await requests(cdp));
  const unpin = taskFromRequest(starts[1]);
  assert.equal(unpin.action, 'unpin');
  assert.equal(unpin.heartbeat.automationID, null);
  assert.equal(unpin.heartbeat.createAllowed, false);
  assert.equal(unpin.heartbeat.desiredState, 'PAUSED');
});

test('unknown manual_hold on Unpin only requests a pause', async t => {
  const cdp = await launchRuntime(t);
  const data = metadata();
  delete data.manual_hold;
  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
    projectData: project({metadata: data}),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 1);
  const task = taskFromRequest(starts[0]);
  assert.equal(task.action, 'unpin');
  assert.equal(task.heartbeatOnly, true);
  assert.equal(task.heartbeat.manualHold, 'unknown');
  assert.equal(task.heartbeat.desiredState, 'PAUSED');
  assert.equal(task.requestedDesiredState, 'PAUSED');
  assert.equal(task.heartbeat.operation, 'PAUSE');
  assert.equal(task.heartbeat.activeStatePolicy, 'ACTIVE_TO_PAUSED');
  assert.equal(task.heartbeat.pausedStatePolicy, 'NOOP');
  assert.equal(task.heartbeat.manualHoldWrite, false);
  assert.equal(task.heartbeat.resumeAllowed, false);
  assert.equal(task.heartbeat.createAllowed, false);
  assert.deepEqual(
    task.heartbeat.preserveConfig,
    ['id', 'target', 'rrule', 'prompt', 'history'],
  );
  assert.equal(task.preserve.projectWrites, 'NONE');
  assert.equal(task.preserve.issueWrites, 'NONE');
  assert.equal(task.preserve.commentWrites, 'NONE');
  assert.equal(task.preserve.manualHoldWrites, 'NONE');
  for (const key of [
    'githubProject',
    'projectIssue',
    'registryWriteback',
    'execution',
    'boardDesiredState',
  ]) {
    assert.equal(Object.hasOwn(task, key), false, `${key} is absent`);
  }
  const text = starts[0].params.input[0].text;
  assert.match(
    text,
    /唯一允许的副作用：把本项目组已登记的唯一 heartbeat 从 ACTIVE 改为 PAUSED/u,
  );
  assert.match(text, /若 heartbeat 已是 PAUSED，本任务幂等 no-op/u);
  assert.match(text, /禁止任何 Project、看板、Issue 或评论写入/u);
  assert.match(text, /不写、不清、不覆盖 manual_hold/u);
  assert.doesNotMatch(
    text,
    /Project：githubProject\.reference 存在则复用/u,
  );
  const projectWrites = (await requests(cdp)).filter(request =>
    request.method.startsWith('project/') &&
    request.method !== 'project/list'
  );
  assert.deepEqual(projectWrites, []);
});

test('repeated and delayed Unpin sends one heartbeat pause', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const first = dispatchRequests(await requests(cdp));
  assert.ok(first.length >= 1);
  const key = first[0].params.clientUserMessageId;

  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 1);

  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await waitFor(async () => {
    const value = await state(cdp);
    return value.installed === true;
  });
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const after = dispatchRequests(await requests(cdp));
  assert.equal(after.length, 1);
  assert.equal(after[0].params.clientUserMessageId, key);
});

test('hot reload with a second window still pauses once', async t => {
  const cdp = await launchRuntime(t);
  const other = await openRuntimePage(t, cdp);
  await installFixture(other, {
    pinned: true,
    windowId: 'window-b',
  });
  await waitFor(async () =>
    (await other.evaluate(
      'globalThis.__codexPlusPinProjectBoard.status()',
    )).projects?.[0]?.dispatch?.phase === 'sent',
  );
  await installFixture(cdp, {
    pinned: false,
    threadData: thread({section: null}),
    windowId: 'window-a',
    resetStorage: false,
  });
  await waitFor(async () => (await state(cdp)).projects?.length === 1);

  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(ADAPTER_RUNTIME);
  await waitFor(async () => (await state(cdp)).installed === true);
  await other.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(false))};
    globalThis.__pinTest.config.thread.section = null;
    globalThis.__pinTest.config.threadReadDelayMs = 300;
  })()`);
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

  await other.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () => {
    const unpins = [
      ...taskRequests(await requests(cdp)),
      ...taskRequests(await other.evaluate('globalThis.__pinTest.requests')),
    ].filter(task => task.action === 'unpin');
    return unpins.length === 1;
  }, 5_000);

  const unpins = [
    ...taskRequests(await requests(cdp)),
    ...taskRequests(await other.evaluate('globalThis.__pinTest.requests')),
  ].filter(task => task.action === 'unpin');
  assert.equal(unpins.length, 1);
  assert.equal(
    new Set(unpins.map(task => task.idempotencyKey)).size,
    1,
  );
  const statuses = [
    await state(cdp),
    await other.evaluate('globalThis.__codexPlusPinProjectBoard.status()'),
  ];
  assert.equal(
    statuses.some(status =>
      JSON.stringify(status.projects ?? []).includes('runtime-disposed')
    ),
    false,
  );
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

test('dispatch ledger write failures block, then stay unknown until retry', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {failDispatchPhase: 'sending'});
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.error ===
      'dispatch-ledger-unavailable',
  );
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);

  await cdp.evaluate(`(() => {
    globalThis.__pinTest.config.failDispatchPhase = 'sent';
    globalThis.__pinTest.config.failDispatchWriteAt = [];
    globalThis.__pinTest.dispatchWrites = 0;
  })()`);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'unknown',
  );
  let starts = dispatchRequests(await requests(cdp));
  assert.ok(starts.length >= 1);
  const firstMessage = starts[0].params.input[0].text;
  assert.equal(
    (await state(cdp)).projects[0].dispatch.error,
    'dispatch-ledger-write-failed',
  );
  const key = starts[0].params.clientUserMessageId;
  const beforeRetry = starts.length;

  await cdp.evaluate('globalThis.__pinTest.config.failDispatchPhase = ""');
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  starts = dispatchRequests(await requests(cdp));
  assert.ok(starts.length > beforeRetry);
  assert.ok(starts.every(request =>
    request.params.clientUserMessageId === key
  ));
  assert.ok(starts.every(request =>
    request.params.input[0].text === firstMessage
  ));
});

test('legacy queue and turn receipts never fall through to CDP relay', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 1);
  const key = starts[0].params.clientUserMessageId;
  const storageKey = `codex-plus.pin-board.v1.dispatch.${PROJECT_ID}`;
  const cases = [
    {
      phase: 'queued',
      kind: 'queue',
      id: '01a25bba-42f0-74a1-bbdc-dccbf0af71e6',
    },
    {
      phase: 'sent',
      kind: 'turn',
      id: '01a25bba-42f0-74a1-bbdc-dccbf0af71e7',
    },
  ];
  for (const legacy of cases) {
    await cdp.evaluate(`(() => {
      localStorage.setItem(
        ${JSON.stringify(storageKey)},
        JSON.stringify({
          key: ${JSON.stringify(key)},
          action: 'pin',
          phase: ${JSON.stringify(legacy.phase)},
          at: 0,
          receipt: {
            kind: ${JSON.stringify(legacy.kind)},
            id: ${JSON.stringify(legacy.id)},
          },
          error: '',
        })
      );
      localStorage.removeItem(
        ${JSON.stringify(`codex-plus.pin-board.v2.state.${PROJECT_ID}`)}
      );
      globalThis.__pinTest.requests = [];
      globalThis.__pinTest.dispatchWrites = 0;
      globalThis.__pinTest.stateWrites = 0;
    })()`);
    await cdp.evaluate(
      'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
    );
    await waitFor(async () =>
      (await state(cdp)).projects?.[0]?.dispatch?.error ===
        'legacy_delivery_unverified',
    );
    const result = await state(cdp);
    assert.equal(dispatchRequests(await requests(cdp)).length, 0);
    assert.equal(result.projects[0].dispatch.phase, 'unknown');
    assert.equal(result.projects[0].dispatch.receipt.kind, legacy.kind);
    assert.equal(result.projects[0].dispatch.receipt.id, legacy.id);
    assert.equal(await cdp.evaluate('globalThis.__pinTest.dispatchWrites'), 0);
    assert.equal(await cdp.evaluate('globalThis.__pinTest.stateWrites'), 1);
    const stored = await cdp.evaluate(`JSON.parse(localStorage.getItem(
      ${JSON.stringify(storageKey)}
    ))`);
    assert.equal(stored.key, key);
    assert.equal(stored.phase, legacy.phase);
    assert.equal(stored.receipt.kind, legacy.kind);
    assert.equal(stored.receipt.id, legacy.id);
    const lifecycle = await cdp.evaluate(`JSON.parse(localStorage.getItem(
      ${JSON.stringify(`codex-plus.pin-board.v2.state.${PROJECT_ID}`)}
    ))`);
    assert.equal(lifecycle.generation, 1);
    assert.equal(lifecycle.key, key);
    assert.equal(lifecycle.legacyUnverified, true);
    assert.equal(lifecycle.migratedFromV1.key, key);
    assert.equal(lifecycle.migratedFromV1.receiptKind, legacy.kind);
  }
});

test('Pin carries Project Bootstrap v1 manager and layered outcome fields', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const task = taskFromRequest(dispatchRequests(await requests(cdp))[0]);
  assert.equal(task.bootstrapContract, 'Cabinet/Project Bootstrap v1');
  assert.equal(task.managerThreadID, THREAD_ID);
  assert.equal(task.managerBindingSource, 'explicit_request');
  assert.equal(task.metadataSource, 'project/update-or-message-port');
  assert.equal(
    task.bootstrapOutcome.project,
    'ENSURE_UNIQUE_FIVE_COLUMN_BOARD',
  );
  assert.equal(
    task.bootstrapOutcome.heartbeat,
    'ENSURE_UNIQUE_ACTIVE_HEARTBEAT',
  );
  assert.equal(task.registryWriteback.projectKey, 'githubProject');
  assert.equal(
    task.registryWriteback.heartbeatAutomationIDKey,
    'heartbeat.automationId',
  );
});

test('mcp-request failure resolves app services from module runtime and delivers from real registry source', async t => {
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
      async deliver(payload) {
        globalThis.__pinTest.requests.push({method: 'relay/deliver', params: payload, input: [{type: 'text', text: payload.message}]});
        return {status: 'delivered', error: '', receipt: {
          kind: 'managed-page-cdp-ui',
          messageReadback: true,
          marker: '[[codex-plus-supervisor-relay/test]]',
        }};
      },
    };
    return true;
  })()`);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  await new Promise(resolve => setTimeout(resolve, 500));
  const evidence = await cdp.evaluate(`(() => ({
    messages: globalThis.__pinTest.officialMessages,
    deliveries: globalThis.__pinTest.requests.map(item => item.method),
    payload: globalThis.__pinTest.requests[0]?.params ?? null,
    globals: globalThis.__pinTestGlobals ?? {appServices: null, injected: null},
    directGlobal: globalThis.appServices ?? null,
    injectedGlobal: globalThis.__codexPlusAppServices ?? null,
    moduleId: globalThis.__pinTestModuleId ?? null,
    adapter: globalThis.__codexPlusAppServerAdapter.status(),
  }))()`);
  assert.deepEqual(evidence.messages[0], {type: 'subscribe', hostId: 'local'});
  assert.equal(evidence.messages[1]?.method, 'project/list');
  assert.equal(evidence.adapter.generation, '11111111-2222-4333-8444-555555555555');
  assert.ok(evidence.deliveries.includes('relay/deliver'));
  assert.equal(evidence.directGlobal, null);
  assert.equal(evidence.injectedGlobal, null);
  assert.equal(evidence.moduleId, 'GaA7');
  const typedTask = JSON.parse(
    /```json\n([\s\S]*?)\n```/u.exec(evidence.payload.message)[1],
  );
  assert.equal(typedTask.managerBindingSource, 'explicit_request');
  assert.ok((await state(cdp)).projects[0].dispatch.phase !== 'unknown');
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
      async deliver(payload) {
        globalThis.__pinTest.requests.push({method: 'relay/deliver', params: payload, input: [{type: 'text', text: payload.message}]});
        return {status: 'delivered', error: '', receipt: {
          kind: 'managed-page-cdp-ui',
          messageReadback: true,
          marker: '[[codex-plus-supervisor-relay/test]]',
        }};
      },
    };
    return true;
  })()`);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.refresh({force:true})');
  await waitFor(async () =>
    (await cdp.evaluate('globalThis.__pinTest.requests.length')) > 0,
  );
  const delivery = await cdp.evaluate(
    'globalThis.__pinTest.requests[0]',
  );
  const payload = delivery.params;
  const typedTask = JSON.parse(/```json\n([\s\S]*?)\n```/u.exec(delivery.input[0].text)[1]);
  assert.equal(typedTask.managerBindingSource, 'explicit_request');
  assert.ok(delivery.input[0].text.includes('registry_source'));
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

test('busy target keeps the same key and waits before retry', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    relayError: 'native_send_unavailable',
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'waiting',
  );
  const before = await state(cdp);
  const key = before.projects[0].dispatch.idempotencyKey;
  const first = dispatchRequests(await requests(cdp));
  assert.ok(first.length >= 1);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    dispatchRequests(await requests(cdp)).length > first.length,
  );
  const after = await state(cdp);
  assert.equal(after.projects[0].dispatch.phase, 'waiting');
  assert.equal(after.projects[0].dispatch.error, 'busy_target_waiting');
  assert.equal(after.projects[0].dispatch.idempotencyKey, key);
  const second = dispatchRequests(await requests(cdp));
  assert.ok(second.length > first.length);
  assert.equal(
    new Set(second.map(request => request.params.idempotencyKey)).size,
    1,
  );
  assert.equal(
    new Set(second.map(request => request.params.input[0].text)).size,
    1,
  );
});
