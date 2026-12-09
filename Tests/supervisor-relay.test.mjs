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
    '../skill/runtime/supervisor-relay.js',
  ),
  'utf8',
);
const PIN_RUNTIME = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../skill/runtime/pin-project-board.js',
  ),
  'utf8',
);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const PROJECT_ID = '01a1bf6d-8434-7b71-ba1d-ab9953caa5f0';
const TARGET_ID = '01a23a76-7603-7041-90de-8e31b94dfe14';
const ORIGINAL_ID = '01a2372c-83a8-7021-bf12-a53cacf208eb';
const CWD = '/Users/longbiao/Projects/codex-plus';
const REPOSITORY = 'felixlark/codex-plus';
const ISSUE_URL = 'https://github.com/felixlark/codex-plus/issues/95';

function registryProject(overrides = {}) {
  return {
    id: PROJECT_ID,
    name: 'codex-plus',
    roots: [{path: CWD}],
    metadata: {
      codex_plus_supervisor_thread_id: TARGET_ID,
      codex_plus_repository: REPOSITORY,
      codex_plus_registry_source: ISSUE_URL,
    },
    ...overrides,
  };
}

function supervisorThread(overrides = {}) {
  return {
    id: TARGET_ID,
    name: '主管｜codex-plus',
    cwd: CWD,
    gitInfo: {originUrl: 'git@github.com:felixlark/codex-plus.git'},
    section: {name: 'Pinned'},
    status: {type: 'idle', activeFlags: []},
    canAcceptDirectInput: true,
    ...overrides,
  };
}

function payload(overrides = {}) {
  return {
    targetThreadID: TARGET_ID,
    expectedCWD: CWD,
    expectedRepository: REPOSITORY,
    idempotencyKey: 'cp-relay-test:delivery-1',
    title: 'Codex Plus #95 验收',
    message: '这是受管页面 CDP 投递验收任务。',
    issueURL: ISSUE_URL,
    ...overrides,
  };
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

async function launchPage(t) {
  assert.equal(existsSync(CHROME), true, `Chrome missing: ${CHROME}`);
  const server = http.createServer((_, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<!doctype html><html><head></head><body></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const pageURL = `http://127.0.0.1:${address.port}/`;
  const profile = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-relay-'));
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
  cdp.pageURL = pageURL;
  return cdp;
}

function fixtureHTML({
  originalDraft,
  targetDraft,
  targetCollapsed,
  staleComposerID,
}) {
  return `
    <style>
      body { margin: 0; font-family: sans-serif; }
      .app-shell-left-panel { width: 280px; height: 140px; overflow-y: auto; }
      .sidebar-pad { height: 180px; }
      [data-app-action-sidebar-thread-row] { min-height: 28px; }
      [data-codex-composer-root] { width: 700px; padding: 16px; }
      [data-codex-composer] {
        min-height: 60px;
        white-space: pre-wrap;
        border: 1px solid #888;
      }
      [data-user-message-bubble] { white-space: pre-wrap; margin: 8px 0; }
    </style>
    <aside class="app-shell-left-panel">
      <section data-app-action-sidebar-section
        data-app-action-sidebar-section-heading="Pinned"
        data-app-action-sidebar-section-collapsed="false">
        <button data-app-action-sidebar-section-toggle
          aria-expanded="true">Pinned</button>
        <div data-app-action-sidebar-thread-row
          data-app-action-sidebar-thread-id="local:${ORIGINAL_ID}"
          data-app-action-sidebar-thread-title="主管｜smart-shadow"
          aria-current="page"
          data-app-action-sidebar-thread-selected="true">
          <button data-interactive-row-button>主管｜smart-shadow</button>
        </div>
      </section>
      <section data-app-action-sidebar-section
        data-app-action-sidebar-section-heading="Projects"
        data-app-action-sidebar-section-collapsed="${targetCollapsed}">
        <button data-app-action-sidebar-section-toggle
          aria-expanded="${!targetCollapsed}">Projects</button>
        <div data-app-action-sidebar-thread-row
          data-app-action-sidebar-thread-id="local:${TARGET_ID}"
          data-app-action-sidebar-thread-title="主管｜codex-plus"
          data-app-action-sidebar-thread-selected="false"
          ${targetCollapsed ? 'hidden' : ''}>
          <button data-interactive-row-button>主管｜codex-plus</button>
        </div>
      </section>
      <div class="sidebar-pad"></div>
      <div class="sidebar-pad"></div>
    </aside>
    <main id="messages"></main>
    <div data-codex-composer-root data-composer-placement="thread">
      <div data-above-composer-portal
        data-above-composer-conversation-id="${ORIGINAL_ID}"></div>
      <div data-composer-layout>
        <div contenteditable="true" role="textbox"
          data-codex-composer>${originalDraft}</div>
        <button type="button" aria-label="Send" data-composer-send>Send</button>
      </div>
    </div>
    ${staleComposerID ? `
      <div data-codex-composer-root
        style="position:absolute;width:0;height:0;padding:0;overflow:hidden">
        <div data-above-composer-portal
          data-above-composer-conversation-id="${staleComposerID}"></div>
        <div contenteditable="true" role="textbox"
          data-codex-composer></div>
      </div>
    ` : ''}
  `;
}

async function installFixture(cdp, {
  resetStorage = true,
  projects = [registryProject()],
  thread = supervisorThread(),
  originalDraft = '保留这段未发送内容',
  targetDraft = '',
  targetCollapsed = false,
  staleComposerID = '',
  suppressReadback = false,
  suppressSendButton = false,
  failRestore = false,
  failRelayLedgerWrite = false,
  useComposerBridge = false,
  bridgeAvailable = true,
} = {}) {
  await cdp.evaluate(`(() => {
    globalThis.__relayFixtureCleanup?.();
    if (${JSON.stringify(resetStorage)}) localStorage.clear();
    document.body.innerHTML = ${JSON.stringify(fixtureHTML({
      originalDraft,
      targetDraft,
      targetCollapsed,
      staleComposerID,
    }))};
    const controller = new AbortController();
    globalThis.__relayFixtureCleanup = () => controller.abort();
    globalThis.__relayTest = {
      requests: [],
      sendClicks: 0,
      drafts: {
        [${JSON.stringify(ORIGINAL_ID)}]: ${JSON.stringify(originalDraft)},
        [${JSON.stringify(TARGET_ID)}]: ${JSON.stringify(targetDraft)},
      },
      currentThreadID: ${JSON.stringify(ORIGINAL_ID)},
      config: ${JSON.stringify({
        projects,
        thread,
        suppressReadback,
        suppressSendButton,
        failRestore,
      })},
    };
    const state = globalThis.__relayTest;
    const editor = document.querySelector('[data-codex-composer]');
    const send = document.querySelector('[data-composer-send]');
    const updateSend = () => {
      const hasText = editor.innerText.trim().length > 0;
      send.hidden = !hasText ||
        state.config.suppressSendButton;
    };
    if (${JSON.stringify(failRelayLedgerWrite)}) {
      const originalSetItem = Storage.prototype.setItem;
      controller.signal.addEventListener('abort', () => {
        Storage.prototype.setItem = originalSetItem;
      }, {once: true});
      Storage.prototype.setItem = function(key, value) {
        if (String(key).startsWith(
          'codex-plus.supervisor-relay.v1.ledger.'
        )) {
          throw new DOMException(
            'relay ledger unavailable',
            'QuotaExceededError'
          );
        }
        return originalSetItem.call(this, key, value);
      };
    }
    const updateSelection = id => {
      for (const row of document.querySelectorAll(
        '[data-app-action-sidebar-thread-row]'
      )) {
        const selected =
          row.getAttribute('data-app-action-sidebar-thread-id') ===
            'local:' + id;
        row.setAttribute(
          'data-app-action-sidebar-thread-selected',
          String(selected)
        );
        if (selected) row.setAttribute('aria-current', 'page');
        else row.removeAttribute('aria-current');
      }
      document.querySelector('[data-above-composer-portal]')
        .setAttribute('data-above-composer-conversation-id', id);
      document.title = id === ${JSON.stringify(TARGET_ID)}
        ? '主管｜codex-plus'
        : '主管｜smart-shadow';
    };
    for (const row of document.querySelectorAll(
      '[data-app-action-sidebar-thread-row]'
    )) {
      const button = row.querySelector('[data-interactive-row-button]');
      button.addEventListener('click', () => {
        const id = row.getAttribute(
          'data-app-action-sidebar-thread-id'
        ).replace(/^local:/u, '');
        if (state.config.failRestore && id === ${JSON.stringify(ORIGINAL_ID)}) {
          return;
        }
        state.drafts[state.currentThreadID] = editor.innerText;
        state.currentThreadID = id;
        editor.textContent = state.drafts[id] ?? '';
        updateSelection(id);
        updateSend();
        document.querySelector('.app-shell-left-panel').scrollTop = 64;
      }, {signal: controller.signal});
    }
    for (const section of document.querySelectorAll(
      '[data-app-action-sidebar-section]'
    )) {
      const toggle = section.querySelector(
        '[data-app-action-sidebar-section-toggle]'
      );
      toggle.addEventListener('click', () => {
        const collapsed =
          section.getAttribute('data-app-action-sidebar-section-collapsed') ===
            'true';
        section.setAttribute(
          'data-app-action-sidebar-section-collapsed',
          String(!collapsed)
        );
        toggle.setAttribute('aria-expanded', String(collapsed));
        for (const row of section.querySelectorAll(
          '[data-app-action-sidebar-thread-row]'
        )) row.hidden = !collapsed;
      }, {signal: controller.signal});
    }
    editor.addEventListener('input', updateSend, {
      signal: controller.signal,
    });
    send.addEventListener('click', () => {
      state.sendClicks += 1;
      const text = editor.innerText;
      if (!state.config.suppressReadback) {
        const bubble = document.createElement('div');
        bubble.setAttribute('data-user-message-bubble', 'true');
        bubble.textContent = text;
        document.querySelector('#messages').append(bubble);
      }
      state.drafts[state.currentThreadID] = '';
      editor.textContent = '';
      updateSend();
    }, {signal: controller.signal});
    if (${JSON.stringify(useComposerBridge)}) {
      const fakeController = {
        view: {
          dom: editor,
          get state() {
            return {doc: {textContent: editor.innerText}};
          },
          someProp(name, callback) {
            if (name !== 'handleKeyDown') return null;
            return callback((view, event) => {
              if (event.key !== 'Enter') return false;
              send.click();
              return true;
            });
          },
        },
        setInputActive() {},
        setText(text) {
          editor.textContent = text;
          updateSend();
        },
        getText() {
          return editor.innerText;
        },
        getPlainText() {
          return editor.innerText;
        },
        hasText() {
          return editor.innerText.trim().length > 0;
        },
        getEnterBehavior() {
          return 'enter';
        },
      };
      Object.defineProperty(editor.parentElement, '__reactFiber$relay', {
        configurable: true,
        value: {
          memoizedProps: {
            onSubmit() {
              send.click();
            },
            composerController: fakeController,
            submitReady: true,
          },
          return: null,
        },
      });
      controller.signal.addEventListener('abort', () => {
        delete editor.parentElement.__reactFiber$relay;
      }, {once: true});
    }
    updateSend();
    if (${JSON.stringify(targetCollapsed)}) {
      for (const row of document.querySelectorAll(
        '[data-app-action-sidebar-section][data-app-action-sidebar-section-heading="Projects"] [data-app-action-sidebar-thread-row]'
      )) row.hidden = true;
    }
    document.querySelector('.app-shell-left-panel').scrollTop = 16;
    if (${JSON.stringify(bridgeAvailable)}) {
      globalThis.electronBridge = {
        sendMessageFromView(message) {
          const request = message.request;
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
          if (request.method === 'project/list') {
            reply({data: state.config.projects, nextCursor: null});
            return;
          }
          if (request.method === 'thread/read') {
            reply({thread: state.config.thread});
            return;
          }
          reply(null, 'unsupported method: ' + request.method);
        },
      };
    } else {
      delete globalThis.electronBridge;
    }
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => await cdp.evaluate(
    'globalThis.__codexPlusSupervisorRelay?.status?.().installed === true',
  ));
}

async function deliver(cdp, value = payload()) {
  return cdp.evaluate(`globalThis.__codexPlusSupervisorRelay.deliver(
    ${JSON.stringify(value)}
  )`);
}

async function fixtureState(cdp) {
  return cdp.evaluate(`(() => ({
    currentThreadID: [...document.querySelectorAll(
      '[data-above-composer-conversation-id]'
    )].find(marker => {
      const root = marker.closest('[data-codex-composer-root]');
      const rect = root?.getBoundingClientRect();
      return rect && rect.width > 0 && rect.height > 0;
    })?.getAttribute('data-above-composer-conversation-id'),
    editorText: [...document.querySelectorAll(
      '[data-codex-composer]'
    )].find(editor => {
      const rect = editor.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    })?.innerText ?? '',
    bubbles: [...document.querySelectorAll(
      '[data-user-message-bubble]'
    )].map(node => node.innerText),
    sendClicks: globalThis.__relayTest.sendClicks,
    requests: globalThis.__relayTest.requests,
    originalDraft: globalThis.__relayTest.drafts[${JSON.stringify(ORIGINAL_ID)}],
    targetDraft: globalThis.__relayTest.drafts[${JSON.stringify(TARGET_ID)}],
    sectionStates: [...document.querySelectorAll(
      '[data-app-action-sidebar-section]'
    )].map(section => ({
      heading: section.getAttribute(
        'data-app-action-sidebar-section-heading'
      ),
      collapsed: section.getAttribute(
        'data-app-action-sidebar-section-collapsed'
      ),
    })),
    sidebarScrollTop: document.querySelector(
      '.app-shell-left-panel'
    ).scrollTop,
  }))()`);
}

test('relay source has no process, worker or retired transport path', () => {
  for (const source of [RUNTIME, PIN_RUNTIME]) {
    for (const forbidden of [
      'thread/queue/add',
      'thread/resume',
      'turn/start',
      'child_process',
      'spawn(',
      'new Worker',
      'server.listen',
      'helper daemon',
      'F Server',
    ]) {
      assert.equal(source.includes(forbidden), false, forbidden);
    }
  }
});

test('delivers once through the native UI and restores the selected task', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetCollapsed: true,
    staleComposerID: '01a23a76-0000-4000-8000-000000000000',
  });
  const result = await deliver(cdp);
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  assert.equal(result.receipt.kind, 'managed-page-cdp-ui');
  assert.equal(result.receipt.messageReadback, true);
  assert.equal(result.restore.ok, true);

  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  assert.equal(state.sendClicks, 1);
  assert.equal(state.bubbles.length, 1);
  assert.match(state.bubbles[0], /Codex Plus #95 验收/u);
  assert.match(state.bubbles[0], new RegExp(result.marker.replace(
    /[.*+?^${}()|[\]\\]/gu,
    '\\$&',
  )));
  assert.match(state.bubbles[0], /https:\/\/github\.com\/felixlark\/codex-plus\/issues\/95/u);
  assert.match(state.bubbles[0], /回复时请使用说人话技能，重新格式化。/u);
  assert.deepEqual(
    state.requests.map(request => request.method),
    ['project/list', 'thread/read'],
  );
  assert.equal(
    state.sectionStates.find(item => item.heading === 'Projects').collapsed,
    'true',
  );
});

test('target draft blocks injection and preserves both drafts', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetDraft: '目标主管已有真实草稿',
  });
  const result = await deliver(cdp);
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'target_composer_draft');
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.bubbles, []);
  assert.equal(state.targetDraft, '目标主管已有真实草稿');
});

test('the native composer submit path works when no visible Send button exists', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    useComposerBridge: true,
    suppressSendButton: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:composer-submit',
  }));
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  assert.equal(result.receipt.submit, 'composer-onSubmit');
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  assert.equal(state.bubbles.length, 1);
});

test('exact cwd, repository and registry identity are required', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    thread: supervisorThread({cwd: '/tmp/other-project'}),
  });
  let result = await deliver(cdp);
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'target_thread_cwd_mismatch');
  assert.equal((await fixtureState(cdp)).sendClicks, 0);

  await installFixture(cdp, {
    thread: supervisorThread({
      gitInfo: {originUrl: 'git@github.com:felixlark/other.git'},
    }),
  });
  result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:identity-2',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'target_thread_repository_mismatch');

  await installFixture(cdp, {projects: []});
  result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:identity-3',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'target_registry_missing');
  assert.equal((await fixtureState(cdp)).sendClicks, 0);
});

test('the same idempotency key never injects twice', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp);
  const first = await deliver(cdp);
  assert.equal(first.status, 'delivered');
  const second = await deliver(cdp);
  assert.equal(second.status, 'delivered');
  assert.equal(second.replayed, true);
  assert.equal((await fixtureState(cdp)).sendClicks, 1);

  const conflict = await deliver(cdp, payload({title: 'changed payload'}));
  assert.equal(conflict.status, 'blocked');
  assert.equal(conflict.error, 'idempotency_conflict');
  assert.equal((await fixtureState(cdp)).sendClicks, 1);
});

test('a delivered receipt survives page reload without a second send', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp);
  assert.equal((await deliver(cdp)).status, 'delivered');
  await cdp.send('Page.reload', {ignoreCache: true});
  await waitFor(async () => await cdp.evaluate(
    'document.readyState === "complete" && Boolean(document.body)',
  ));
  await installFixture(cdp, {
    resetStorage: false,
    bridgeAvailable: false,
  });
  const replay = await deliver(cdp);
  assert.equal(replay.status, 'delivered');
  assert.equal(replay.replayed, true);
  assert.equal((await fixtureState(cdp)).sendClicks, 0);
});

test('an interrupted sending ledger becomes unknown without reinjection', async t => {
  const cdp = await launchPage(t);
  const value = payload({
    idempotencyKey: 'cp-relay-test:interrupted',
  });
  await installFixture(cdp, {
    bridgeAvailable: false,
  });
  await cdp.evaluate(`(async () => {
    const value = ${JSON.stringify(value)};
    const enc = new TextEncoder();
    const hash = async text => [...new Uint8Array(
      await crypto.subtle.digest('SHA-256', enc.encode(text))
    )].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const digest = await hash([
      'codex-plus.supervisor-relay/v1',
      value.targetThreadID,
      value.expectedRepository,
      value.idempotencyKey,
    ].join('\\n'));
    const payloadHash = await hash(JSON.stringify({
      targetThreadID: value.targetThreadID,
      expectedCWD: value.expectedCWD,
      expectedRepository: value.expectedRepository,
      idempotencyKey: value.idempotencyKey,
      title: value.title,
      message: value.message,
      issueURL: value.issueURL,
    }));
    localStorage.setItem(
      'codex-plus.supervisor-relay.v1.ledger.' + digest,
      JSON.stringify({
        schema: 'codex-plus.supervisor-relay/v1',
        digest,
        idempotencyKey: value.idempotencyKey,
        targetThreadID: value.targetThreadID,
        payloadHash,
        status: 'sending',
        error: '',
        receipt: null,
      })
    );
  })()`);
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'unknown');
  assert.equal(result.error, 'interrupted_delivery');
  assert.equal(result.replayed, true);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.requests, []);
});

test('missing CDP bridge fails before navigation and injection', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {bridgeAvailable: false});
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:bridge-missing',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'app_server_bridge_unavailable');
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.bubbles, []);
});

test('an unwritable relay ledger blocks before navigation or injection', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    failRelayLedgerWrite: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:ledger-unavailable',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'relay_ledger_unavailable');
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.bubbles, []);
});

test('a missing native send action leaves the task unknown and unsent', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    suppressSendButton: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:send-missing',
  }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.error, 'native_send_unavailable');
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.bubbles, []);
});

test('send readback failure is unknown and does not retry the same key', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    suppressReadback: true,
  });
  const value = payload({
    idempotencyKey: 'cp-relay-test:no-readback',
  });
  const first = await deliver(cdp, value);
  assert.equal(first.status, 'unknown');
  assert.equal(first.error, 'message_readback_unconfirmed');
  const second = await deliver(cdp, value);
  assert.equal(second.status, 'unknown');
  assert.equal(second.replayed, true);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.deepEqual(state.bubbles, []);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
});

test('restore failure returns unknown instead of delivered', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    failRestore: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:restore-failure',
  }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.receipt.messageReadback, true);
  assert.equal(result.restore.ok, false);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
});
