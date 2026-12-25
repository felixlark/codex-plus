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
    '../skill/runtime/receipt-store.js',
  ),
  'utf8',
) + readFileSync(
  path.resolve(
    import.meta.dirname,
    '../skill/runtime/supervisor-relay.js',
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
  const runtimeModule = `export const __webpack_require__ = id => {
    if (id !== 'GaA7') return undefined;
    return globalThis.__relayModuleFactory
      ? {appServices: globalThis.__relayModuleFactory()}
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
  cdp.runtimeModuleURL = new URL('/runtime.mjs', pageURL).href;
  return cdp;
}

function fixtureHTML({
  originalDraft,
  targetDraft,
  targetCollapsed,
  staleComposerID,
  targetRowMissing = false,
  searchResults = [],
  searchQuery = '',
  searchFilter = false,
}) {
  return `
    <style>
      body { margin: 0; font-family: sans-serif; }
      .app-shell-left-panel { width: 280px; height: 140px; overflow-y: auto; }
      .sidebar-pad { height: 180px; }
      [data-app-action-sidebar-thread-row] { min-height: 28px; }
      [data-codex-composer-root] { width: 700px; padding: 16px; }
      [data-app-shell-focus-area="main"] { display: block; width: 760px; }
      [data-codex-composer] {
        min-height: 60px;
        white-space: pre-wrap;
        border: 1px solid #888;
      }
      [data-user-message-bubble] { white-space: pre-wrap; margin: 8px 0; }
      .unified-search-dialog { position: fixed; inset: 80px 20px auto; min-height: 120px; background: white; }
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
          ${targetCollapsed || targetRowMissing ? 'hidden' : ''}>
          <button data-interactive-row-button>主管｜codex-plus</button>
        </div>
      </section>
      <div class="sidebar-pad"></div>
      <div class="sidebar-pad"></div>
    </aside>
    <section data-app-shell-focus-area="main" id="main-focus">
      <div id="messages"></div>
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
    </section>
    <aside data-app-shell-focus-area="right-panel" id="right-panel">
      <div id="right-messages"></div>
    </aside>
    <button type="button" aria-label="Search" data-search-open>Search</button>
    <div role="dialog" class="unified-search-dialog" ${searchResults.length ? '' : 'hidden'}>
      <input aria-label="Search" placeholder="Search ChatGPT" cmdk-input="" value="${searchQuery}">
      <div data-search-results>
        ${searchResults.map(result => `
          <div role="option" cmdk-item="" data-search-result-key="local:${result.threadID}" data-value="command-menu-async-result:chats:local:${result.threadID}">
            ${result.title}
          </div>
        `).join('')}
      </div>
    </div>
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
  remountAfterInject = false,
  originalAttachmentID = '',
  targetAttachmentID = '',
  loseOriginalAttachmentsOnReturn = false,
  originalAttachmentReturnLabel = '',
  duplicateReadbackOnSend = false,
  exposeStaleTransition = false,
  spaceBeforeURLAfterSetText = false,
  stripCodeFencesAfterSetText = false,
  queuedReadback = false,
  readbackDelayMs = 0,
  bridgeAvailable = true,
  targetRowMissing = false,
  searchResults = [],
  searchQuery = '',
  searchFilter = false,
} = {}) {
  await cdp.evaluate(`(() => {
    globalThis.__relayFixtureCleanup?.();
    if (${JSON.stringify(resetStorage)}) localStorage.clear();
    document.body.innerHTML = ${JSON.stringify(fixtureHTML({
      originalDraft,
      targetDraft,
      targetCollapsed,
      staleComposerID,
      targetRowMissing,
      searchResults,
      searchQuery,
      searchFilter,
    }))};
    const controller = new AbortController();
    globalThis.__relayFixtureCleanup = () => controller.abort();
    globalThis.__relayTest = {
      requests: [],
      sendClicks: 0,
      remounted: false,
      drafts: {
        [${JSON.stringify(ORIGINAL_ID)}]: ${JSON.stringify(originalDraft)},
        [${JSON.stringify(TARGET_ID)}]: ${JSON.stringify(targetDraft)},
      },
      currentThreadID: ${JSON.stringify(ORIGINAL_ID)},
      originalReturnCount: 0,
      transitionShown: false,
      attachments: {
        [${JSON.stringify(ORIGINAL_ID)}]: ${JSON.stringify(
          originalAttachmentID ? [originalAttachmentID] : []
        )},
        [${JSON.stringify(TARGET_ID)}]: ${JSON.stringify(
          targetAttachmentID ? [targetAttachmentID] : []
        )},
      },
      config: ${JSON.stringify({
        projects,
        thread,
        suppressReadback,
        suppressSendButton,
        failRestore,
        remountAfterInject,
        loseOriginalAttachmentsOnReturn,
        originalAttachmentReturnLabel,
        duplicateReadbackOnSend,
        exposeStaleTransition,
        spaceBeforeURLAfterSetText,
        stripCodeFencesAfterSetText,
        queuedReadback,
        readbackDelayMs,
      })},
    };
    const state = globalThis.__relayTest;
    globalThis.__relaySearchResults = ${JSON.stringify(searchResults)};
    const generated = 'ddd11111-2222-4333-8444-555555555555';
    const manager = {
      sendRequest(method, params) {
        state.officialPortRequests ??= [];
        state.officialPortRequests.push({method, params});
        let result = {};
        if (method === 'project/list') {
          result = {data: state.config.projects, nextCursor: null};
        } else if (method === 'thread/read') {
          result = {thread: state.config.thread};
        }
        return Promise.resolve(result);
      },
      dup() { return this; },
      [Symbol.dispose]() {},
    };
    const script = document.createElement('script');
    script.type = 'module';
    script.src = ${JSON.stringify(cdp.runtimeModuleURL)};
    globalThis.__relayModuleFactory = () => ({
      appServerManagers: {
        subscribe(hostId, callback) {
          if (!${JSON.stringify(bridgeAvailable)}) return {unsubscribe() {}};
          queueMicrotask(() => callback({
            status: 'ready',
            directPortGeneration: generated,
            manager,
          }));
          return {unsubscribe() {}};
        },
      },
    });
    document.head.append(script);
    const officialListener = event => {
      if (
        !${JSON.stringify(bridgeAvailable)} ||
        event.data?.type !== 'codex_desktop:connect-app-server-manager' ||
        event.data.hostId !== 'local' ||
        event.ports?.length !== 1
      ) return;
      const managerPort = event.ports[0];
      state.officialPortRequests = [];
      state.officialPort = managerPort;
      managerPort.onmessage = messageEvent => {
        const request = messageEvent.data;
        state.officialPortRequests.push(request);
        state.requests.push({method: request.method, params: request.params});
        let result = {};
        if (request.method === 'project/list') {
          result = {data: state.config.projects, nextCursor: null};
        } else if (request.method === 'thread/read') {
          result = {thread: state.config.thread};
        }
        managerPort.postMessage({
          jsonrpc: '2.0',
          id: request.id,
          result,
        });
      };
      managerPort.start?.();
    };
    window.addEventListener('message', officialListener);
    controller.signal.addEventListener('abort', () => {
      window.removeEventListener('message', officialListener);
      state.officialPort?.close?.();
    }, {once: true});
    const mainArea = () => document.querySelector(
      '[data-app-shell-focus-area="main"]'
    );
    const activeRoot = () => [...mainArea().querySelectorAll(
      '[data-above-composer-conversation-id]'
    )].map(marker => marker.closest('[data-codex-composer-root]'))
      .find(root => {
        const rect = root?.getBoundingClientRect();
        return rect && rect.width > 0 && rect.height > 0;
      }) ?? null;
    const searchOpen = document.querySelector('[data-search-open]');
    const searchDialog = document.querySelector('.unified-search-dialog');
    searchOpen.addEventListener('click', () => {
      searchDialog.hidden = false;
    });
    searchDialog.querySelector('input').addEventListener('keydown', event => {
      if (event.key === 'Escape') searchDialog.hidden = true;
    });
    for (const result of searchDialog.querySelectorAll('[role="option"]')) {
      result.addEventListener('click', () => {
        const currentEditor = activeEditor();
        const currentRoot = currentEditor?.closest('[data-codex-composer-root]');
        state.drafts[state.currentThreadID] = currentEditor?.innerText ?? '';
        state.attachments[state.currentThreadID] = [...currentRoot
          ?.querySelectorAll('[data-composer-attachment-pill]') ?? []].map(
            node => node.getAttribute('data-testid')
          );
        searchDialog.hidden = true;
        state.currentThreadID = result.getAttribute('data-search-result-key')
          .replace(/^local:/u, '');
        const oldRoot = activeRoot();
        const clone = oldRoot.cloneNode(true);
        clone.querySelector('[data-above-composer-portal]')
          .setAttribute('data-above-composer-conversation-id', state.currentThreadID);
        const cloneEditor = clone.querySelector('[data-codex-composer]');
        cloneEditor.textContent = state.drafts[state.currentThreadID] ?? '';
        const cloneSend = clone.querySelector('[data-composer-send]');
        cloneSend.hidden = false;
        oldRoot.style.cssText =
          'position:absolute;width:0;height:0;padding:0;overflow:hidden';
        oldRoot.after(clone);
        const searchRoot = clone;
        const searchEditor = cloneEditor;
        state.drafts[state.currentThreadID] = '';
        const attachments = searchRoot.querySelector('[data-attachment-container]');
        attachments.textContent = '';
        const send = searchRoot.querySelector('[data-composer-send]');
        send.hidden = false;
        send.addEventListener('click', () => {
          document.querySelector('[data-stale-transition]')?.remove();
          state.sendClicks += 1;
          const text = searchEditor.innerText;
          const bubble = document.createElement('div');
          bubble.setAttribute('data-user-message-bubble', 'true');
          bubble.textContent = text;
          document.querySelector('#messages').append(bubble);
          state.drafts[state.currentThreadID] = '';
          searchEditor.textContent = '';
          send.hidden = true;
        });
        updateSelection(state.currentThreadID);
      });
    }
    if (${JSON.stringify(searchFilter)}) {
      const input = searchDialog.querySelector('input');
      input.addEventListener('input', () => {
        const query = input.value.trim();
        const container = searchDialog.querySelector('[data-search-results]');
        container.replaceChildren();
        if (!query) return;
        for (const result of globalThis.__relaySearchResults ?? []) {
          if (!result.title.includes(query)) continue;
          const item = document.createElement('div');
          item.setAttribute('role', 'option');
          item.setAttribute('cmdk-item', '');
          item.setAttribute('data-search-result-key', 'local:' + result.threadID);
          item.setAttribute('data-value', 'command-menu-async-result:chats:local:' + result.threadID);
          item.textContent = result.title;
          item.addEventListener('click', () => {
            const clickEvent = new MouseEvent('click', {bubbles: true});
            item.dispatchEvent(clickEvent);
          });
          container.append(item);
        }
        for (const item of container.querySelectorAll('[role="option"]')) {
          item.addEventListener('click', () => {
            const currentEditor = activeEditor();
            const currentRoot = currentEditor?.closest('[data-codex-composer-root]');
            state.drafts[state.currentThreadID] = currentEditor?.innerText ?? '';
            searchDialog.hidden = true;
            state.currentThreadID = item.getAttribute('data-search-result-key')
              .replace(/^local:/u, '');
            const oldRoot = activeRoot();
            const clone = oldRoot.cloneNode(true);
            clone.querySelector('[data-above-composer-portal]')
              .setAttribute('data-above-composer-conversation-id', state.currentThreadID);
            const cloneEditor = clone.querySelector('[data-codex-composer]');
            cloneEditor.textContent = state.drafts[state.currentThreadID] ?? '';
            const cloneSend = clone.querySelector('[data-composer-send]');
            cloneSend.hidden = false;
            oldRoot.style.cssText =
              'position:absolute;width:0;height:0;padding:0;overflow:hidden';
            oldRoot.after(clone);
            const searchRoot = clone;
            const searchEditor = cloneEditor;
            state.drafts[state.currentThreadID] = '';
            searchRoot.querySelector('[data-attachment-container]').textContent = '';
            const send = cloneSend;
            send.addEventListener('click', () => {
              state.sendClicks += 1;
              const bubble = document.createElement('div');
              bubble.setAttribute('data-user-message-bubble', 'true');
              bubble.textContent = searchEditor.innerText;
              document.querySelector('#messages').append(bubble);
              state.drafts[state.currentThreadID] = '';
              searchEditor.textContent = '';
              send.hidden = true;
            });
            updateSelection(state.currentThreadID);
          });
        }
      });
    }
    const activeEditor = () => activeRoot()?.querySelector(
      '[data-codex-composer][role="textbox"]'
    ) ?? null;
    const activeSend = () => activeRoot()?.querySelector(
      '[data-composer-send]'
    ) ?? null;
    let editor = activeEditor();
    let send = activeSend();
    const renderDraft = (targetEditor, id) => {
      const root = targetEditor.closest('[data-codex-composer-root]');
      targetEditor.textContent = state.drafts[id] ?? '';
      let attachments = root.querySelector(
        '[data-attachment-container]'
      );
      if (!attachments) {
        attachments = document.createElement('span');
        attachments.setAttribute('data-attachment-container', 'true');
        root.append(attachments);
      }
      attachments.textContent = '';
      for (const attachmentID of state.attachments[id] ?? []) {
        const attachment = document.createElement('button');
        attachment.setAttribute('type', 'button');
        attachment.setAttribute('data-composer-attachment-pill', 'true');
        attachment.setAttribute('data-testid', attachmentID);
        attachment.textContent =
          id === ${JSON.stringify(ORIGINAL_ID)} &&
          state.originalReturnCount > 0 &&
          state.config.originalAttachmentReturnLabel
            ? state.config.originalAttachmentReturnLabel
            : attachmentID;
        attachments.append(attachment);
      }
    };
    renderDraft(editor, state.currentThreadID);
    const updateSend = () => {
      const currentEditor = activeEditor();
      const currentSend = activeSend();
      if (!currentEditor || !currentSend) return;
      const hasText = currentEditor.innerText.trim().length > 0;
      currentSend.hidden = !hasText ||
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
      const marker = [...mainArea().querySelectorAll(
        '[data-above-composer-conversation-id]'
      )].map(candidate => ({
        candidate,
        root: candidate.closest('[data-codex-composer-root]'),
      })).find(item => {
        const rect = item.root?.getBoundingClientRect();
        return rect && rect.width > 0 && rect.height > 0;
      })?.candidate;
      marker?.setAttribute('data-above-composer-conversation-id', id);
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
        const currentEditor = activeEditor();
        const currentRoot = currentEditor?.closest(
          '[data-codex-composer-root]'
        );
        state.drafts[state.currentThreadID] = currentEditor?.innerText ?? '';
        state.attachments[state.currentThreadID] = [...currentRoot
          ?.querySelectorAll('[data-composer-attachment-pill]') ?? []].map(
            node => node.getAttribute('data-testid')
          );
        if (
          state.config.loseOriginalAttachmentsOnReturn &&
          id === ${JSON.stringify(ORIGINAL_ID)}
        ) {
          state.attachments[${JSON.stringify(ORIGINAL_ID)}] = [];
        }
        state.currentThreadID = id;
        if (id === ${JSON.stringify(ORIGINAL_ID)}) {
          state.originalReturnCount += 1;
        }
        renderDraft(currentEditor, id);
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
    editor.addEventListener('input', () => {
      updateSend();
      const currentEditor = activeEditor();
      if (
        !state.config.exposeStaleTransition ||
        state.transitionShown ||
        !currentEditor?.innerText.includes(
          'codex-plus-supervisor-relay'
        )
      ) {
        return;
      }
      state.transitionShown = true;
      const stale = document.createElement('div');
      stale.setAttribute('data-codex-composer-root', '');
      stale.setAttribute('data-stale-transition', 'true');
      stale.style.cssText = 'position:absolute;width:200px;height:40px';
      const marker = document.createElement('div');
      marker.setAttribute(
        'data-above-composer-conversation-id',
        '01a20000-0000-4000-8000-000000000001'
      );
      stale.append(marker);
      activeRoot().after(stale);
    }, {signal: controller.signal});
    send.addEventListener('click', () => {
      document.querySelector('[data-stale-transition]')?.remove();
      const currentEditor = activeEditor();
      state.sendClicks += 1;
      const text = currentEditor.innerText;
      const appendReadback = () => {
        if (state.config.suppressReadback) return;
        if (state.config.queuedReadback) {
          const preview = document.createElement('div');
          preview.setAttribute('role', 'group');
          preview.setAttribute(
            'aria-label',
            'Preview queued message 1: ' + text.slice(0, 80)
          );
          const body = document.createElement('div');
          body.textContent = text;
          preview.append(body);
          document.querySelector('#messages').append(preview);
        } else {
          const copies = state.config.duplicateReadbackOnSend ? 2 : 1;
          for (let index = 0; index < copies; index += 1) {
            const bubble = document.createElement('div');
            bubble.setAttribute('data-user-message-bubble', 'true');
            bubble.textContent = text;
            document.querySelector('#messages').append(bubble);
          }
        }
      };
      if (state.config.readbackDelayMs > 0) {
        setTimeout(appendReadback, state.config.readbackDelayMs);
      } else {
        appendReadback();
      }
      state.drafts[state.currentThreadID] = '';
      renderDraft(currentEditor, state.currentThreadID);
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
          const fence = String.fromCharCode(96).repeat(3);
          const newline = String.fromCharCode(10);
          let rendered = (
            state.config.stripCodeFencesAfterSetText
              ? text
                .split(newline)
                .filter(line => !line.trim().startsWith(fence))
                .join(newline)
              : text
          );
          if (state.config.spaceBeforeURLAfterSetText) {
            rendered = rendered.replace('https://', ' https://');
          }
          editor.textContent = rendered;
          updateSend();
          if (state.config.remountAfterInject && !state.remounted) {
            state.remounted = true;
            const oldRoot = activeRoot();
            const clone = oldRoot.cloneNode(true);
            const cloneEditor = clone.querySelector(
              '[data-codex-composer][role="textbox"]'
            );
            cloneEditor.textContent = rendered;
            const cloneSend = clone.querySelector('[data-composer-send]');
            cloneSend.hidden = false;
            oldRoot.style.cssText =
              'position:absolute;width:0;height:0;padding:0;overflow:hidden';
            oldRoot.after(clone);
          }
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
  await cdp.evaluate(ADAPTER_RUNTIME);
  await waitFor(async () => await cdp.evaluate(
    'globalThis.__codexPlusSupervisorRelay?.status?.().installed === true',
  ));
}

async function deliver(cdp, value = payload()) {
  return cdp.evaluate(`globalThis.__codexPlusSupervisorRelay.deliver(
    ${JSON.stringify(value)}
  )`);
}

async function relayDigests(cdp, value = payload()) {
  return cdp.evaluate(`(async () => {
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
      targetProjectGroupID: value.targetProjectGroupID ?? '',
      expectedCWD: value.expectedCWD,
      expectedRepository: value.expectedRepository,
      batchID: value.batchID ?? '',
      idempotencyKey: value.idempotencyKey,
      title: value.title,
      message: value.message,
      issueURL: value.issueURL,
    }));
    return {
      digest,
      payloadHash,
      marker: '[[codex-plus-supervisor-relay/v1:' + digest + ']]',
    };
  })()`);
}

async function seedLedger(cdp, value, status, {
  digest,
  payloadHash,
  receipt = null,
  error = '',
} = {}) {
  const computed = digest
    ? {digest, payloadHash}
    : await relayDigests(cdp, value);
  await cdp.evaluate(`(() => {
    const value = ${JSON.stringify(value)};
    localStorage.setItem(
      'codex-plus.supervisor-relay.v1.ledger.' +
        ${JSON.stringify(computed.digest)},
      JSON.stringify({
        schema: 'codex-plus.supervisor-relay/v1',
        digest: ${JSON.stringify(computed.digest)},
        idempotencyKey: value.idempotencyKey,
        targetThreadID: value.targetThreadID,
        payloadHash: ${JSON.stringify(computed.payloadHash)},
        status: ${JSON.stringify(status)},
        error: ${JSON.stringify(error)},
        receipt: ${JSON.stringify(receipt)},
      })
    );
  })()`);
  return computed;
}

async function fixtureState(cdp) {
  return cdp.evaluate(`(() => {
    const main = document.querySelector(
      '[data-app-shell-focus-area="main"]'
    );
    const marker = [...main.querySelectorAll(
      '[data-above-composer-conversation-id]'
    )].find(candidate => {
      const root = candidate.closest('[data-codex-composer-root]');
      const rect = root?.getBoundingClientRect();
      return rect && rect.width > 0 && rect.height > 0;
    });
    const root = marker?.closest('[data-codex-composer-root]');
    const editor = root
      ?.querySelector('[data-codex-composer][role="textbox"]');
    return {
      currentThreadID: marker?.getAttribute(
        'data-above-composer-conversation-id'
      ),
      editorText: editor?.innerText ?? '',
      attachments: [...root?.querySelectorAll(
        '[data-composer-attachment-pill]'
      ) ?? []].map(node => node.getAttribute('data-testid')),
      attachmentLabels: [...root?.querySelectorAll(
        '[data-composer-attachment-pill]'
      ) ?? []].map(node => (node.innerText ?? '').trim()),
      bubbles: [...main.querySelectorAll(
        '[data-user-message-bubble]'
      )].map(node => node.innerText),
      queuedMessages: [...main.querySelectorAll(
        '[role="group"][aria-label^="Preview queued message"]'
      )].map(node => node.innerText),
      rightPanelText: document.querySelector(
        '[data-app-shell-focus-area="right-panel"]'
      )?.innerText ?? '',
      sendClicks: globalThis.__relayTest.sendClicks,
      transitionShown: globalThis.__relayTest.transitionShown,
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
    };
  })()`);
}

test('relay source has no process, worker or retired transport path', () => {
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
    assert.equal(RUNTIME.includes(forbidden), false, forbidden);
  }
});

test('delivers once through the native UI and restores the selected task', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetCollapsed: true,
    staleComposerID: '01a23a76-0000-4000-8000-000000000000',
    originalAttachmentID: 'attachment-original-1',
  });
  const before = await fixtureState(cdp);
  await cdp.evaluate(`globalThis.electronBridge.sendMessageFromView = async () => {
    throw new Error('"mcp-request" is not implemented in Electron');
  }`);
  const result = await deliver(cdp);
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  assert.equal(result.receipt.kind, 'managed-page-cdp-ui');
  assert.equal(result.receipt.messageReadback, true);
  assert.equal(result.restore.ok, true);
  assert.equal(result.restore.attachmentsRestored, true);
  assert.equal(result.restore.scrollRestored, true);

  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  assert.equal(state.sendClicks, 1);
  assert.deepEqual(state.attachments, ['attachment-original-1']);
  assert.equal(state.sidebarScrollTop, before.sidebarScrollTop);
  assert.equal(state.bubbles.length, 1);
  assert.match(state.bubbles[0], /Codex Plus #95 验收/u);
  assert.match(state.bubbles[0], new RegExp(result.marker.replace(
    /[.*+?^${}()|[\]\\]/gu,
    '\\$&',
  )));
  assert.match(state.bubbles[0], /https:\/\/github\.com\/felixlark\/codex-plus\/issues\/95/u);
  assert.match(state.bubbles[0], /回复时请使用说人话技能，重新格式化。/u);
  assert.deepEqual(
    await cdp.evaluate('(globalThis.__relayTest.officialPortRequests ?? []).map(request => request.method)'),
    ['project/list', 'thread/read'],
  );
  assert.equal(
    state.sectionStates.find(item => item.heading === 'Projects').collapsed,
    'true',
  );
});

test('default search results are replaced by the unique typed target', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetRowMissing: true,
    searchFilter: true,
    searchResults: [
      {threadID: ORIGINAL_ID, title: '主管｜smart-shadow'},
      {threadID: TARGET_ID, title: '主管｜codex-plus'},
    ],
  });
  const result = await deliver(cdp);
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  assert.equal(result.restore.ok, true);
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.bubbles.length, 1);
});

test('typed search with no exact thread id fails closed', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetRowMissing: true,
    searchFilter: true,
    searchResults: [
      {threadID: ORIGINAL_ID, title: '主管｜smart-shadow'},
    ],
  });
  const result = await deliver(cdp);
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.equal(result.error, 'search_result_missing');
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.sendClicks, 0);
  assert.equal(state.bubbles.length, 0);
});

test('default unrelated results never open the target thread', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetRowMissing: true,
    searchResults: [
      {threadID: ORIGINAL_ID, title: '主管｜smart-shadow'},
    ],
  });
  const result = await deliver(cdp);
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.equal(result.error, 'search_result_missing');
  const state = await fixtureState(cdp);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.sendClicks, 0);
  assert.equal(state.bubbles.length, 0);
});

test('a transient second visible composer does not block the target send', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    exposeStaleTransition: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:transition-composer',
  }));
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  const state = await fixtureState(cdp);
  assert.equal(state.transitionShown, true);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  assert.equal(state.bubbles.length, 1);
  assert.match(state.bubbles[0], /codex-plus-supervisor-relay/u);
});

test('controller-rendered spacing and queued preview still deliver', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    useComposerBridge: true,
    spaceBeforeURLAfterSetText: true,
    queuedReadback: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:autolink-spacing',
  }));
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.queuedMessages.length, 1);
  assert.match(state.queuedMessages[0], / https:\/\/github\.com\/felixlark\/codex-plus\/issues\/95/u);
  assert.match(state.queuedMessages[0], new RegExp(result.marker.replace(
    /[.*+?^${}()|[\]\\]/gu,
    '\\$&',
  )));
});

test('rendered markdown code fences do not strand the injected task', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    useComposerBridge: true,
    stripCodeFencesAfterSetText: true,
  });
  const message = [
    '[Codex Plus｜项目组 Unpin 暂停任务]',
    '只暂停唯一 heartbeat，不改 Project。',
    '```json',
    JSON.stringify({action: 'unpin', preserve: {projectWrites: 'NONE'}}, null, 2),
    '```',
    '回复时请使用说人话技能，重新格式化。',
  ].join('\n');
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:rendered-code-fence',
    message,
  }));
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.targetDraft, '');
  assert.equal(state.bubbles.length, 1);
  assert.match(state.bubbles[0], /"projectWrites": "NONE"/u);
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

test('an attachment outside the textbox still blocks the target draft', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    targetAttachmentID: 'attachment-target-1',
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:target-root-attachment',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'target_composer_draft');
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.bubbles, []);
});

test('a right-panel conversation and marker cannot stand in for main', async t => {
  const cdp = await launchPage(t);
  const value = payload({
    idempotencyKey: 'cp-relay-test:right-panel-noise',
  });
  await installFixture(cdp);
  const {marker} = await relayDigests(cdp, value);
  const before = await cdp.evaluate(`(() => {
    const right = document.querySelector(
      '[data-app-shell-focus-area="right-panel"]'
    );
    right.innerHTML = \`
      <div data-codex-composer-root>
        <div data-above-composer-conversation-id="right-thread"></div>
        <div contenteditable="true" role="textbox"
          data-codex-composer>右栏会话草稿</div>
      </div>
      <div id="right-messages"></div>
    \`;
    const bubble = document.createElement('div');
    bubble.setAttribute('data-user-message-bubble', 'true');
    bubble.textContent = ${JSON.stringify(marker)};
    right.querySelector('#right-messages').append(bubble);
    return right.innerText;
  })()`);
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.bubbles.length, 1);
  assert.match(state.bubbles[0], /codex-plus-supervisor-relay/u);
  assert.equal(state.rightPanelText, before);
  assert.match(state.rightPanelText, /右栏会话草稿/u);
});

test('an unavailable main focus area fails closed', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-shell-focus-area="main"]'
    ).setAttribute('data-app-shell-focus-area', 'not-main');
  })()`);
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:main-missing',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'main_focus_area_unavailable');
  assert.equal(
    await cdp.evaluate('globalThis.__relayTest.sendClicks'),
    0,
  );
});

test('attachment loss or a changed pill label fails restore', async t => {
  const cdp = await launchPage(t);
  const cases = [
    {
      key: 'cp-relay-test:attachment-loss',
      fixture: {loseOriginalAttachmentsOnReturn: true},
      attachments: [],
      labels: [],
    },
    {
      key: 'cp-relay-test:attachment-label-change',
      fixture: {originalAttachmentReturnLabel: 'attachment-renamed-1'},
      attachments: ['attachment-original-1'],
      labels: ['attachment-renamed-1'],
    },
  ];
  for (const testCase of cases) {
    await installFixture(cdp, {
      originalAttachmentID: 'attachment-original-1',
      ...testCase.fixture,
    });
    const result = await deliver(cdp, payload({
      idempotencyKey: testCase.key,
    }));
    assert.equal(result.status, 'unknown');
    assert.equal(result.error, 'original_attachments_restore_failed');
    assert.equal(result.receipt.messageReadback, true);
    assert.equal(result.restore.attachmentsRestored, false);
    const state = await fixtureState(cdp);
    assert.equal(state.sendClicks, 1);
    assert.deepEqual(state.attachments, testCase.attachments);
    assert.deepEqual(state.attachmentLabels, testCase.labels);
  }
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

test('a replaced target composer is never submitted through the old editor', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    useComposerBridge: true,
    remountAfterInject: true,
  });
  const result = await deliver(cdp, payload({
    idempotencyKey: 'cp-relay-test:composer-replaced',
  }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.error, 'target_composer_replaced');
  assert.equal(result.receipt.messageReadback, false);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.editorText, '保留这段未发送内容');
  const targetDrafts = await cdp.evaluate(`(() => [
    ...document.querySelectorAll(
      '[data-above-composer-conversation-id="${TARGET_ID}"]'
    )
  ].map(marker => marker.closest('[data-codex-composer-root]')
    ?.querySelector('[data-codex-composer]')?.innerText ?? ''))()`);
  assert.ok(targetDrafts.every(text => text.trim() === ''));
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

test('batch delivery can identify an unregistered project group', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    projects: [registryProject({metadata: {}})],
  });
  const result = await deliver(cdp, payload({
    targetProjectGroupID: PROJECT_ID,
    batchID: 'cp-batch-test-1',
    idempotencyKey: 'cp-relay-test:batch-unregistered',
    issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
  }));
  assert.equal(result.status, 'delivered');
  assert.equal(result.receipt.messageReadback, true);
  assert.equal((await fixtureState(cdp)).sendClicks, 1);
});

test('batch delivery rejects an ambiguous exact project root', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    projects: [
      registryProject({metadata: {}}),
      registryProject({
        id: '01a1c8d1-7b0b-7af0-8152-ad3f7a8b3792',
        metadata: {},
      }),
    ],
  });
  const result = await deliver(cdp, payload({
    targetProjectGroupID: PROJECT_ID,
    batchID: 'cp-batch-test-2',
    idempotencyKey: 'cp-relay-test:batch-ambiguous',
    issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'target_project_group_ambiguous');
  assert.equal((await fixtureState(cdp)).sendClicks, 0);
});

test('batch delivery resolves overlapping roots by exact project name', async t => {
  const cdp = await launchPage(t);
  const executiveCWD = '/Users/longbiao/Documents/Executive';
  const executiveID = '01a1c399-4710-7983-8b63-ed1a6ee3f9cd';
  await installFixture(cdp, {
    projects: [
      registryProject({
        id: '01a1c397-99ea-7021-94cb-181f9ce53773',
        name: 'Networking',
        roots: [
          {path: '/Users/longbiao/Documents/Networking'},
          {path: executiveCWD},
        ],
        metadata: {},
      }),
      registryProject({
        id: executiveID,
        name: 'Executive',
        roots: [{path: executiveCWD}],
        metadata: {},
      }),
    ],
    thread: supervisorThread({
      name: '主管｜行政部',
      cwd: executiveCWD,
      gitInfo: {originUrl: 'git@github.com:smart-shadow/Executive.git'},
    }),
  });
  const result = await deliver(cdp, payload({
    targetProjectGroupID: executiveID,
    batchID: 'cp-batch-test-overlap',
    expectedCWD: executiveCWD,
    expectedRepository: 'smart-shadow/Executive',
    idempotencyKey: 'cp-relay-test:batch-overlap',
    issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
  }));
  assert.equal(result.status, 'delivered');
  assert.equal((await fixtureState(cdp)).sendClicks, 1);
});

test('batch delivery allows a source Issue outside the target repository', async t => {
  const cdp = await launchPage(t);
  const cwd = '/Users/longbiao/Projects/chat-type';
  const repository = 'felixlark/chat-type';
  await installFixture(cdp, {
    projects: [registryProject({
      id: '01a0492e-2a90-7881-8941-95bf19c38830',
      name: 'chat-type',
      roots: [{path: cwd}],
      metadata: {},
    })],
    thread: supervisorThread({
      cwd,
      gitInfo: {originUrl: 'git@github.com:felixlark/chat-type.git'},
    }),
  });
  const value = payload({
    targetProjectGroupID: '01a0492e-2a90-7881-8941-95bf19c38830',
    batchID: 'cp-batch-test-3',
    expectedCWD: cwd,
    expectedRepository: repository,
    idempotencyKey: 'cp-relay-test:batch-cross-repo',
    issueURL: 'https://github.com/felixlark/codex-plus/issues/98',
  });
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'delivered');
  const withoutBatch = await deliver(cdp, {
    ...value,
    batchID: '',
    idempotencyKey: 'cp-relay-test:batch-cross-repo-2',
  });
  assert.equal(withoutBatch.status, 'blocked');
  assert.equal(withoutBatch.error, 'issue_repository_mismatch');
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

test('concurrent same-key calls send once and keep delivered', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    readbackDelayMs: 1_200,
  });
  const value = payload({
    idempotencyKey: 'cp-relay-test:concurrent',
  });
  const [first, second] = await Promise.all([
    deliver(cdp, value),
    deliver(cdp, value),
  ]);
  assert.equal(first.status, 'delivered', JSON.stringify(first));
  assert.equal(second.status, 'delivered', JSON.stringify(second));
  assert.equal([first, second].filter(result => result.replayed).length, 1);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.bubbles.length, 1);
  const entry = await cdp.evaluate(`(async () => {
    const enc = new TextEncoder();
    const hash = async text => [...new Uint8Array(
      await crypto.subtle.digest('SHA-256', enc.encode(text))
    )].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const digest = await hash([
      'codex-plus.supervisor-relay/v1',
      ${JSON.stringify(value.targetThreadID)},
      ${JSON.stringify(value.expectedRepository)},
      ${JSON.stringify(value.idempotencyKey)},
    ].join('\\n'));
    return JSON.parse(localStorage.getItem(
      'codex-plus.supervisor-relay.v1.ledger.' + digest
    ));
  })()`);
  assert.equal(entry.status, 'delivered');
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
  await seedLedger(cdp, value, 'sending');
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'unknown');
  assert.equal(result.error, 'interrupted_delivery');
  assert.equal(result.replayed, true);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.requests, []);
});

test('a sending ledger written before the lock becomes unknown without TDZ', async t => {
  const cdp = await launchPage(t);
  const value = payload({
    idempotencyKey: 'cp-relay-test:sending-before-lock',
  });
  const digests = await relayDigests(cdp, value);
  await installFixture(cdp);
  await cdp.evaluate(`(() => {
    const original = navigator.locks.request.bind(navigator.locks);
    Object.defineProperty(navigator.locks, 'request', {
      configurable: true,
      value(...args) {
        if (!globalThis.__seededBeforeLock) {
          globalThis.__seededBeforeLock = true;
          localStorage.setItem(
            'codex-plus.supervisor-relay.v1.ledger.' +
              ${JSON.stringify(digests.digest)},
            JSON.stringify({
              schema: 'codex-plus.supervisor-relay/v1',
              digest: ${JSON.stringify(digests.digest)},
              idempotencyKey: ${JSON.stringify(value.idempotencyKey)},
              targetThreadID: ${JSON.stringify(value.targetThreadID)},
              payloadHash: ${JSON.stringify(digests.payloadHash)},
              status: 'sending',
              error: '',
              receipt: null,
            })
          );
        }
        return original(...args);
      },
    });
  })()`);
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'unknown');
  assert.equal(result.error, 'interrupted_delivery');
  assert.equal(result.replayed, true);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.deepEqual(state.requests, []);
});

test('an existing page marker restores delivered and persists its ledger', async t => {
  const cdp = await launchPage(t);
  const value = payload({
    idempotencyKey: 'cp-relay-test:marker-recovery',
  });
  await installFixture(cdp, {
    targetDraft: '目标主管后来补的真实草稿',
  });
  const {digest, marker} = await relayDigests(cdp, value);
  await cdp.evaluate(`(() => {
    const bubble = document.createElement('div');
    bubble.setAttribute('data-user-message-bubble', 'true');
    bubble.textContent = ${JSON.stringify(marker)};
    document.querySelector('#messages').append(bubble);
  })()`);
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'delivered', JSON.stringify(result));
  assert.equal(result.receipt.recoveredFromMessage, true);
  assert.equal(result.restore.ok, true);
  let state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.equal(state.currentThreadID, ORIGINAL_ID);
  assert.equal(state.targetDraft, '目标主管后来补的真实草稿');
  const entry = await cdp.evaluate(`JSON.parse(localStorage.getItem(
    'codex-plus.supervisor-relay.v1.ledger.' +
      ${JSON.stringify(digest)}
  ))`);
  assert.equal(entry.status, 'delivered');
  const replay = await deliver(cdp, value);
  assert.equal(replay.status, 'delivered');
  assert.equal(replay.replayed, true);
  state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.equal(state.targetDraft, '目标主管后来补的真实草稿');
});

test('duplicate page markers never recover as delivered', async t => {
  const cdp = await launchPage(t);
  const value = payload({
    idempotencyKey: 'cp-relay-test:marker-duplicate-recovery',
  });
  await installFixture(cdp);
  const {marker} = await relayDigests(cdp, value);
  await cdp.evaluate(`(() => {
    for (let index = 0; index < 2; index += 1) {
      const bubble = document.createElement('div');
      bubble.setAttribute('data-user-message-bubble', 'true');
      bubble.textContent = ${JSON.stringify(marker)};
      document.querySelector('#messages').append(bubble);
    }
  })()`);
  const result = await deliver(cdp, value);
  assert.equal(result.status, 'blocked');
  assert.equal(result.error, 'marker_duplicate');
  assert.equal(result.detail.markerMatches, 2);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 0);
  assert.equal(state.bubbles.length, 2);
});

test('a duplicate marker after send stays unknown without reinjection', async t => {
  const cdp = await launchPage(t);
  await installFixture(cdp, {
    duplicateReadbackOnSend: true,
  });
  const value = payload({
    idempotencyKey: 'cp-relay-test:marker-duplicate-send',
  });
  const first = await deliver(cdp, value);
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  assert.equal(first.error, 'marker_duplicate');
  assert.equal(first.detail.markerMatches, 2);
  const second = await deliver(cdp, value);
  assert.equal(second.status, 'unknown');
  assert.equal(second.replayed, true);
  const state = await fixtureState(cdp);
  assert.equal(state.sendClicks, 1);
  assert.equal(state.bubbles.length, 2);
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
