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

function metadata(overrides = {}) {
  return {
    codex_plus_supervisor_thread_id: THREAD_ID,
    codex_plus_repository: REPOSITORY,
    codex_plus_github_project: '',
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
  return cdp;
}

async function installFixture(cdp, {
  pinned = true,
  collapsed = false,
  projectData = project(),
  threadData = thread(),
  failProjectList = false,
  failTurnStart = false,
  windowId = 'current-window',
  preloadWindows = null,
} = {}) {
  await cdp.evaluate(`(() => {
    localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem(
      'codex-plus.pin-board.window-id.v1',
      ${JSON.stringify(windowId)}
    );
    document.body.innerHTML = ${JSON.stringify(pinnedDOM(pinned, collapsed))};
    globalThis.__pinTest = {
      requests: [],
      turnCount: 0,
      queueCount: 0,
      lastTurnClientID: '',
      lastQueueClientID: '',
      config: ${JSON.stringify({
        projects: [projectData],
        thread: threadData,
        failProjectList,
        failTurnStart,
      })},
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
          reply({thread: config.thread});
          return;
        }
        if (request.method === 'turn/start') {
          if (config.failTurnStart) {
            reply(null, 'turn start failed');
            return;
          }
          state.turnCount += 1;
          state.lastTurnClientID = request.params.clientUserMessageId;
          reply({
            turn: {
              id: 'turn-' + state.turnCount,
              status: 'inProgress',
              items: [],
            },
          });
          return;
        }
        if (request.method === 'thread/items/list') {
          reply({
            data: state.lastTurnClientID ? [{
              turnId: request.params.turnId,
              item: {
                type: 'userMessage',
                id: 'item-' + state.turnCount,
                clientId: state.lastTurnClientID,
                content: [],
              },
            }] : [],
          });
          return;
        }
        if (request.method === 'thread/queue/add') {
          state.queueCount += 1;
          state.lastQueueClientID = request.params.clientUserMessageId;
          reply({
            queuedSubmission: {
              id: 'queue-' + state.queueCount,
              clientUserMessageId: state.lastQueueClientID,
              input: request.params.input,
            },
          });
          return;
        }
        if (request.method === 'thread/queue/list') {
          reply({
            data: state.lastQueueClientID ? [{
              id: 'queue-' + state.queueCount,
              clientUserMessageId: state.lastQueueClientID,
              input: [],
            }] : [],
          });
          return;
        }
        reply(null, 'unsupported method: ' + request.method);
      },
    };
    return true;
  })()`);
  if (preloadWindows) {
    const storeKey = `codex-plus.pin-board.v1.${projectData.id}`;
    await cdp.evaluate(`(() => {
      localStorage.setItem(
        ${JSON.stringify(storeKey)},
        ${JSON.stringify(JSON.stringify({
          schema: 1,
          windows: preloadWindows,
        }))}
      );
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

function taskFromRequest(request) {
  const text = request.params?.input?.[0]?.text ?? '';
  const match = /```json\n([\s\S]*?)\n```/u.exec(text);
  assert.ok(match, 'structured task JSON is present');
  return JSON.parse(match[1]);
}

function dispatchRequests(list, method = 'turn/start') {
  return list.filter(request => request.method === method);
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
  assert.equal(task.action, 'pin');
  assert.equal(task.projectGroupID, PROJECT_ID);
  assert.equal(task.supervisorThreadID, THREAD_ID);
  assert.equal(task.repository, REPOSITORY);
  assert.equal(task.githubProject.reference, null);
  assert.equal(task.githubProject.absenceConfirmed, true);
  assert.equal(task.heartbeat.automationID, 'codex-plus');
  assert.equal(task.heartbeat.desiredState, 'ACTIVE');
  assert.equal(task.heartbeat.manualHold, 'false');
  assert.equal(task.heartbeat.resumeAllowed, true);
  assert.equal(task.coverage, 'complete');
  assert.match(task.factRevision, /^sha256:[0-9a-f]{64}$/u);
  assert.match(task.idempotencyKey, /^cp-pin-v1:[0-9a-f]{64}$/u);
  assert.equal(
    starts[0].params.clientUserMessageId,
    task.idempotencyKey,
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

test('all covered windows must be unpinned before a pause task', async t => {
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
      'other-window': {
        windowId: 'other-window',
        pinned: true,
        evidence: 'pinned-row',
        observedAt: Date.now(),
      },
    },
  });
  const storeKey = `codex-plus.pin-board.v1.${PROJECT_ID}`;
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent',
  );
  let list = await requests(cdp);
  assert.equal(dispatchRequests(list).length, 1);
  assert.equal(taskFromRequest(dispatchRequests(list)[0]).action, 'pin');

  await cdp.evaluate(`(() => {
    const key = ${JSON.stringify(storeKey)};
    const value = JSON.parse(localStorage.getItem(key));
    value.windows['other-window'].pinned = false;
    value.windows['other-window'].evidence = 'canonical-unpinned';
    value.windows['other-window'].observedAt = Date.now();
    localStorage.setItem(key, JSON.stringify(value));
  })()`);
  await cdp.evaluate(
    'globalThis.__codexPlusPinProjectBoard.refresh({force:true})',
  );
  await waitFor(async () => {
    const value = await requests(cdp);
    return dispatchRequests(value).length === 2 &&
      (await state(cdp)).projects?.[0]?.dispatch?.phase === 'sent';
  });
  list = await requests(cdp);
  const starts = dispatchRequests(list);
  assert.equal(starts.length, 2);
  const unpin = taskFromRequest(starts[1]);
  assert.equal(unpin.action, 'unpin');
  assert.equal(unpin.requestedDesiredState, 'PAUSED');
  assert.equal(unpin.heartbeat.desiredState, 'PAUSED');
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
});

test('unknown manual_hold fails closed with no dispatch', async t => {
  const cdp = await launchRuntime(t);
  const data = metadata();
  delete data.codex_plus_manual_hold;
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
});

test('an active supervisor thread uses the native queue and reads it back', async t => {
  const cdp = await launchRuntime(t);
  await installFixture(cdp, {
    threadData: thread({status: {type: 'active', activeFlags: []}}),
  });
  await waitFor(async () =>
    (await state(cdp)).projects?.[0]?.dispatch?.phase === 'queued',
  );
  const list = await requests(cdp);
  assert.equal(dispatchRequests(list, 'turn/start').length, 0);
  assert.equal(dispatchRequests(list, 'thread/queue/add').length, 1);
  assert.equal(dispatchRequests(list, 'thread/queue/list').length, 1);
  const task = taskFromRequest(
    list.find(request => request.method === 'thread/queue/add'),
  );
  assert.equal(task.action, 'pin');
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
