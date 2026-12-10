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
    codex_plus_supervisor_thread_id: THREAD_ID,
    codex_plus_repository: REPOSITORY,
    codex_plus_github_project: '',
    codex_plus_github_project_owner: 'smart-shadow',
    codex_plus_heartbeat_automation_id: 'codex-plus',
    codex_plus_manual_hold: 'false',
    codex_plus_registry_source:
      'https://github.com/felixlark/codex-plus/issues/91',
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

function pinnedRowsDOM(rows = [], collapsed = false) {
  return `
    <div data-app-action-sidebar-section
      data-app-action-sidebar-section-heading="Pinned"
      data-app-action-sidebar-section-collapsed="${collapsed}">
      ${rows.map(row => `
        <div data-app-action-sidebar-thread-row
          data-app-action-sidebar-thread-id="local:${row.id}"
          data-app-action-sidebar-thread-pinned="true"
          data-app-action-sidebar-thread-title="${row.title ?? ''}"></div>
      `).join('')}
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
  const server = http.createServer((_, response) => {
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
  threadData = thread(),
  threads = null,
  turnsByThread = null,
  pinnedRows = null,
  windowProjectID = null,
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
} = {}) {
  await cdp.evaluate(`(() => {
    if (${JSON.stringify(resetStorage)}) localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem(
      'codex-plus.pin-board.window-id.v1',
      ${JSON.stringify(windowId)}
    );
    document.body.innerHTML = ${
      JSON.stringify(
        pinnedRows
          ? pinnedRowsDOM(pinnedRows, collapsed)
          : pinnedDOM(pinned, collapsed),
      )
    };
    globalThis.__pinTest = {
      requests: [],
      relayPayloads: {},
      dispatchWrites: 0,
      stateWrites: 0,
      config: ${JSON.stringify({
        projects: projects ?? [projectData],
        thread: threadData,
        threads: threads ?? null,
        turnsByThread: turnsByThread ?? null,
        failProjectList,
        failTurnStart,
        throwRelay,
        failThreadRead,
        threadReadDelayMs,
        suppressReadback,
        failDispatchWriteAt,
        failDispatchPhase,
      })},
    };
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
              reply({
                thread: config.threads?.[request.params.threadId]
                  ?? config.thread,
              });
            }, config.threadReadDelayMs);
          } else {
            reply({
              thread: config.threads?.[request.params.threadId]
                ?? config.thread,
            });
          }
          return;
        }
        if (request.method === 'thread/turns/list') {
          reply({
            data: config.turnsByThread?.[request.params.threadId] ?? [],
            nextCursor: null,
            backwardsCursor: null,
          });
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
    const prefix = `codex-plus.pin-board.v1.window.${
      windowProjectID ?? projectData.id
    }:`;
    await cdp.evaluate(`(() => {
      const prefix = ${JSON.stringify(prefix)};
      const windows = ${JSON.stringify(preloadWindows)};
      for (const [id, record] of Object.entries(windows)) {
        localStorage.setItem(prefix + id, JSON.stringify(record));
      }
    })()`);
  }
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
  await waitFor(async () => {
    const status = await state(cdp);
    return status.projects?.[0]?.dispatch?.phase === 'sent';
  });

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
    'codex_plus_github_project',
  );
  assert.equal(
    task.registryWriteback.projectIssueKey,
    'codex_plus_project_issue',
  );
  assert.equal(
    task.registryWriteback.heartbeatAutomationIDKey,
    'codex_plus_heartbeat_automation_id',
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
    metadata().codex_plus_registry_source,
  );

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
  assert.equal(first.length, 1);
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
        codex_plus_manual_hold: 'true',
        codex_plus_manual_hold_reason: '用户手工暂停',
        codex_plus_manual_hold_at: '2026-12-09T12:00:00.000Z',
        codex_plus_manual_hold_actor: 'felixlark',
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

test('unknown manual_hold dispatches a single round without heartbeat writes', async t => {
  const cdp = await launchRuntime(t);
  const data = metadata();
  delete data.codex_plus_manual_hold;
  await installFixture(cdp, {
    projectData: project({metadata: data}),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const starts = dispatchRequests(await requests(cdp));
  assert.equal(starts.length, 1);
  const task = taskFromRequest(starts[0]);
  assert.equal(task.action, 'pin');
  assert.equal(task.heartbeat.desiredState, 'UNCHANGED');
  assert.equal(task.heartbeat.manualHold, 'unknown');
  assert.equal(task.heartbeat.resumeAllowed, false);
  assert.equal(task.requestedDesiredState, 'UNCHANGED');
  assert.match(
    starts[0].params.input[0].text,
    /manual_hold=unknown：heartbeat 保持原状/u,
  );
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
      codex_plus_supervisor_thread_id:
        '01a23a76-7603-7041-90de-8e31b94dfe15',
      codex_plus_registry_source:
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
  await cdp.evaluate('globalThis.__pinTest.config.failProjectList = true');
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.error?.includes(
      'project list failed',
    ),
  );
  const record = JSON.parse(await cdp.evaluate(`localStorage.getItem(
    'codex-plus.pin-board.v1.window.${PROJECT_ID}:current-window'
  )`));
  assert.equal(record.pinned, null);
  assert.equal(record.evidence, 'registry-unavailable');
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
  delete data.codex_plus_heartbeat_automation_id;
  data.codex_plus_heartbeat_rrule =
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
  assert.equal(pin.heartbeat.rrule, data.codex_plus_heartbeat_rrule);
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
  delete data.codex_plus_manual_hold;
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
  assert.equal(first.length, 1);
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
  await wait(500);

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
      codex_plus_supervisor_thread_id:
        '01a23a76-7603-7041-90de-8e31b94dfe15',
      codex_plus_repository: 'felixlark/codex-plus-second',
      codex_plus_registry_source:
        'https://github.com/felixlark/codex-plus-second/issues/1',
      codex_plus_heartbeat_automation_id: 'codex-plus-second',
      codex_plus_github_project: sharedProject,
    }),
    roots: [{path: '/Users/longbiao/Projects/codex-plus-second'}],
  });
  await installFixture(cdp, {
    projects: [
      project({
        metadata: metadata({
          codex_plus_github_project: sharedProject,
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
    codex_plus_project_issue:
      'https://github.com/felixlark/not-codex-plus/issues/1',
  });
  await installFixture(cdp, {
    projectData: project({metadata: data}),
  });
  await waitFor(async () => (await state(cdp)).invalid.length > 0);
  assert.equal(dispatchRequests(await requests(cdp)).length, 0);
  assert.ok(
    (await state(cdp)).invalid.some(item =>
      item.missing.includes('codex_plus_project_issue')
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
          codex_plus_registry_source: registrySource,
        }),
      }),
    });
    await waitFor(async () => (await state(cdp)).invalid.length > 0);
    assert.equal(dispatchRequests(await requests(cdp)).length, 0);
    assert.ok(
      (await state(cdp)).invalid.some(item =>
        item.missing.includes('codex_plus_registry_source')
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

test('batch dispatches once per installed Pinned supervisor', async t => {
  const cdp = await launchRuntime(t);
  const transmissionProjectID = '01a1c393-07bb-7532-9c2b-423c970a6569';
  const transmissionThreadID = '01a21f47-d8ac-72f0-a7f2-7b1ab75abd57';
  const transmissionCWD = '/Users/longbiao/Documents/Transmission';
  const financeProjectID = '01a1c398-86ea-7792-b379-439594592623';
  const financeThreadID = '01a20e0f-95d3-7b72-ac98-59c24b61dd42';
  const financeCWD = '/Users/longbiao/Documents/Finance';
  const projects = [
    project(),
    {
      id: transmissionProjectID,
      name: 'Transmission',
      metadata: {},
      roots: [{path: transmissionCWD}],
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: financeProjectID,
      name: 'Finance',
      metadata: {
        codex_plus_manual_hold: 'true',
        codex_plus_manual_hold_reason: '用户手工暂停',
        codex_plus_manual_hold_at: '2026-12-09T12:00:00.000Z',
        codex_plus_manual_hold_actor: 'felixlark',
      },
      roots: [{path: financeCWD}],
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  const threads = {
    [THREAD_ID]: thread(),
    [transmissionThreadID]: thread({
      id: transmissionThreadID,
      name: '主管｜信息部',
      cwd: transmissionCWD,
      gitInfo: {
        originUrl: 'git@github.com:smart-shadow/Transmission.git',
      },
    }),
    [financeThreadID]: thread({
      id: financeThreadID,
      name: '主管｜财务部',
      cwd: financeCWD,
      gitInfo: {
        originUrl: 'git@github.com:smart-shadow/Finance.git',
      },
    }),
  };
  await installFixture(cdp, {
    projects,
    threads,
    pinnedRows: [
      {id: THREAD_ID, title: '主管｜codex-plus'},
      {id: transmissionThreadID, title: '主管｜信息部'},
      {id: financeThreadID, title: '主管｜财务部'},
    ],
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const result = await cdp.evaluate(
    `globalThis.__codexPlusPinProjectBoard.startBatch({
      batchID: 'cp-batch-test-1',
      issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
      label: 'Pinned 批量单轮',
      consumptionTimeoutMs: 1000
    })`,
  );
  assert.equal(result.denominator, 3);
  assert.equal(result.verified, 3);
  assert.equal(result.delivered, 3);
  const starts = dispatchRequests(await requests(cdp))
    .filter(request => request.params.batchID);
  assert.equal(starts.length, 3);
  const tasks = starts.map(taskFromRequest);
  assert.equal(new Set(tasks.map(task => task.idempotencyKey)).size, 3);
  assert.ok(tasks.every(task =>
    /^cp-pin-batch-v1:[0-9a-f]{64}$/u.test(task.idempotencyKey)
  ));
  const codexPlus = tasks.find(task => task.repository === REPOSITORY);
  const transmission = tasks.find(
    task => task.repository === 'smart-shadow/Transmission',
  );
  const finance = tasks.find(
    task => task.repository === 'smart-shadow/Finance',
  );
  assert.equal(codexPlus.heartbeat.manualHold, 'false');
  assert.equal(codexPlus.heartbeat.desiredState, 'ACTIVE');
  assert.equal(codexPlus.heartbeat.resumeAllowed, true);
  assert.equal(codexPlus.registry.status, 'registered');
  assert.equal(transmission.heartbeat.manualHold, 'unknown');
  assert.equal(transmission.heartbeat.desiredState, 'UNCHANGED');
  assert.equal(transmission.heartbeat.resumeAllowed, false);
  assert.equal(transmission.heartbeat.createAllowed, false);
  assert.equal(transmission.registry.status, 'unregistered');
  assert.equal(transmission.boardDesiredState, 'REUSE_ONLY');
  assert.equal(finance.heartbeat.manualHold, 'true');
  assert.equal(finance.heartbeat.desiredState, 'PAUSED');
  assert.equal(finance.heartbeat.resumeAllowed, false);
  assert.equal(finance.registry.status, 'partial');
  assert.match(
    starts.find(request =>
      taskFromRequest(request).repository === 'smart-shadow/Finance'
    ).params.input[0].text,
    /manual_hold=true：heartbeat 保持或核回 PAUSED/u,
  );
  assert.match(
    starts.find(request =>
      taskFromRequest(request).repository === 'smart-shadow/Transmission'
    ).params.input[0].text,
    /manual_hold=unknown：本批次不把它作为投递门禁/u,
  );

  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.resumeBatch()');
  const after = dispatchRequests(await requests(cdp))
    .filter(request => request.params.batchID);
  assert.equal(after.length, 3);
  assert.deepEqual(
    after.map(request => request.params.clientUserMessageId),
    starts.map(request => request.params.clientUserMessageId),
  );
});

test('batch fails closed on non-supervisor, missing project and duplicate writer', async t => {
  const cdp = await launchRuntime(t);
  const duplicateProjectID = '01a1c392-021f-72f2-8d9b-eb0f948a1100';
  const duplicateCWD = '/Users/longbiao/Documents/Cabinet';
  const specialistThreadID = '01a25f2f-5367-7103-a582-f44c6551393c';
  const specialistCWD = '/Users/longbiao/Documents/Publication';
  const duplicateA = '01a23494-a536-7612-b5c6-f7ef4c656166';
  const duplicateB = '01a23494-a537-7612-b5c6-f7ef4c656167';
  const missingCWDThread = '01a23494-a538-7612-b5c6-f7ef4c656168';
  const projects = [
    project(),
    {
      id: duplicateProjectID,
      name: 'Cabinet',
      metadata: {},
      roots: [{path: duplicateCWD}],
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: '01a1c39b-e996-72e1-9b27-9e20c3ea6638',
      name: 'Publication',
      metadata: {},
      roots: [{path: specialistCWD}],
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  const threads = {
    [THREAD_ID]: thread(),
    [duplicateA]: thread({
      id: duplicateA,
      name: '主管｜办公室',
      cwd: duplicateCWD,
      gitInfo: {originUrl: 'git@github.com:smart-shadow/Cabinet.git'},
    }),
    [duplicateB]: thread({
      id: duplicateB,
      name: '主管｜办公室',
      cwd: duplicateCWD,
      gitInfo: {originUrl: 'git@github.com:smart-shadow/Cabinet.git'},
    }),
    [specialistThreadID]: thread({
      id: specialistThreadID,
      name: '专员 #98｜批量测试',
      cwd: specialistCWD,
      gitInfo: {originUrl: 'git@github.com:smart-shadow/Publication.git'},
    }),
    [missingCWDThread]: thread({
      id: missingCWDThread,
      name: '主管｜无项目',
      cwd: '/tmp/no-project',
      gitInfo: {originUrl: 'git@github.com:felixlark/no-project.git'},
    }),
  };
  await installFixture(cdp, {
    projects,
    threads,
    pinnedRows: [
      {id: THREAD_ID, title: '主管｜codex-plus'},
      {id: duplicateA, title: '主管｜办公室'},
      {id: duplicateB, title: '主管｜办公室'},
      {id: specialistThreadID, title: '专员 #98｜批量测试'},
      {id: missingCWDThread, title: '主管｜无项目'},
    ],
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const result = await cdp.evaluate(
    `globalThis.__codexPlusPinProjectBoard.startBatch({
      batchID: 'cp-batch-test-2',
      issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
      consumptionTimeoutMs: 1000
    })`,
  );
  assert.equal(result.denominator, 5);
  assert.equal(result.delivered, 1);
  const byThread = new Map(
    result.targets.map(target => [target.threadID, target]),
  );
  assert.equal(byThread.get(THREAD_ID).phase, 'delivered');
  assert.equal(byThread.get(duplicateA).phase, 'blocked');
  assert.equal(byThread.get(duplicateA).error, 'duplicate-supervisor');
  assert.equal(byThread.get(duplicateB).phase, 'blocked');
  assert.equal(byThread.get(duplicateB).error, 'duplicate-supervisor');
  assert.equal(byThread.get(specialistThreadID).phase, 'blocked');
  assert.equal(byThread.get(specialistThreadID).error, 'thread-not-manager');
  assert.equal(byThread.get(missingCWDThread).phase, 'blocked');
  assert.equal(byThread.get(missingCWDThread).error, 'project-group-missing');
  const batchStarts = dispatchRequests(await requests(cdp))
    .filter(request => request.params.batchID);
  assert.equal(batchStarts.length, 1);
});

test('batch consumption records a matching supervisor turn', async t => {
  const cdp = await launchRuntime(t);
  const marker = '[[codex-plus-supervisor-relay/test]]';
  await installFixture(cdp, {
    turnsByThread: {
      [THREAD_ID]: [{
        id: 'turn-batch-1',
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [{type: 'text', text: `task ${marker}`}],
          },
          {
            type: 'agentMessage',
            text: '本轮已办理',
          },
        ],
      }],
    },
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const result = await cdp.evaluate(
    `globalThis.__codexPlusPinProjectBoard.startBatch({
      batchID: 'cp-batch-test-3',
      issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
      consumptionTimeoutMs: 1000
    })`,
  );
  assert.equal(result.delivered, 1);
  assert.equal(result.consumed, 1);
  assert.equal(result.targets[0].consumption, 'completed');
  assert.equal(result.targets[0].turnID, 'turn-batch-1');
  assert.equal(result.targets[0].turnStatus, 'completed');
});

test('batch reload reuses the same target key without resending', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp);
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  const first = await cdp.evaluate(
    `globalThis.__codexPlusPinProjectBoard.startBatch({
      batchID: 'cp-batch-test-reload',
      issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
      consumptionTimeoutMs: 1000
    })`,
  );
  assert.equal(first.delivered, 1);
  const before = dispatchRequests(await requests(cdp))
    .filter(request => request.params.batchID);
  assert.equal(before.length, 1);
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.dispose()');
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await cdp.evaluate('globalThis.__codexPlusPinProjectBoard.resumeBatch()');
  const after = dispatchRequests(await requests(cdp))
    .filter(request => request.params.batchID);
  assert.equal(after.length, 1);
  assert.equal(
    after[0].params.clientUserMessageId,
    before[0].params.clientUserMessageId,
  );
  const batch = (await state(cdp)).batch;
  assert.equal(batch.batchID, 'cp-batch-test-reload');
  assert.equal(batch.targets[0].key, before[0].params.clientUserMessageId);
});

test('batch resolves overlapping department roots by official project identity', async t => {
  const cdp = await launchRuntime(t);
  const cabinetID = '01a1c392-021f-72f2-8d9b-eb0f948a1100';
  const cabinetCWD = '/Users/longbiao/Documents/Cabinet';
  const developmentID = '01a1c39b-4b1d-7e22-8445-108799619188';
  const developmentCWD = '/Users/longbiao/Documents/Development';
  const networkingID = '01a1c397-99ea-7021-94cb-181f9ce53773';
  const networkingCWD = '/Users/longbiao/Documents/Networking';
  const executiveID = '01a1c399-4710-7983-8b63-ed1a6ee3f9cd';
  const executiveCWD = '/Users/longbiao/Documents/Executive';
  const officeThreadID = '01a23494-a536-7612-b5c6-f7ef4c656166';
  const executiveThreadID = '01a20d82-c4d9-7a60-95a2-b6cd6e8d8a1b';
  await installFixture(cdp, {
    projects: [
      {
        id: cabinetID,
        name: 'Cabinet',
        metadata: {},
        roots: [{path: cabinetCWD}],
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: developmentID,
        name: 'Development',
        metadata: {},
        roots: [{path: developmentCWD}, {path: cabinetCWD}],
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: networkingID,
        name: 'Networking',
        metadata: {},
        roots: [{path: networkingCWD}, {path: executiveCWD}],
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: executiveID,
        name: 'Executive',
        metadata: {},
        roots: [{path: executiveCWD}],
        createdAt: 1,
        updatedAt: 2,
      },
    ],
    threads: {
      [officeThreadID]: thread({
        id: officeThreadID,
        name: '主管｜办公室',
        cwd: cabinetCWD,
        projectId: cabinetID,
        gitInfo: {originUrl: 'git@github.com:smart-shadow/Cabinet.git'},
      }),
      [executiveThreadID]: thread({
        id: executiveThreadID,
        name: '主管｜行政部',
        cwd: executiveCWD,
        projectId: null,
        gitInfo: {originUrl: 'git@github.com:smart-shadow/Executive.git'},
      }),
    },
    pinnedRows: [
      {id: officeThreadID, title: '主管｜办公室'},
      {id: executiveThreadID, title: '主管｜行政部'},
    ],
  });
  const result = await cdp.evaluate(
    `globalThis.__codexPlusPinProjectBoard.startBatch({
      batchID: 'cp-batch-test-overlap',
      issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
      consumptionTimeoutMs: 1000
    })`,
  );
  assert.equal(result.denominator, 2);
  assert.equal(result.delivered, 2);
  const byThread = new Map(
    result.targets.map(target => [target.threadID, target]),
  );
  assert.equal(byThread.get(officeThreadID).projectGroupID, cabinetID);
  assert.equal(
    byThread.get(officeThreadID).projectResolution,
    'thread-project-id',
  );
  assert.equal(byThread.get(executiveThreadID).projectGroupID, executiveID);
  assert.equal(
    byThread.get(executiveThreadID).projectResolution,
    'exact-root-project-name',
  );
});
