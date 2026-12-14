import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(
  readFileSync(path.join(root, 'skill/manifest.json'), 'utf8'),
);
const RUNTIME = readFileSync(
  path.join(root, 'skill/runtime/codex-plus.js'),
  'utf8',
).replaceAll('"__CODEX_PLUS_VERSION__"', JSON.stringify(manifest.version));
const FIXTURE = `
  <div data-sidebar-navigation-root="true">
    <nav role="navigation"></nav>
    <div class="relative z-20 shrink-0"><div class="flex items-center h-toolbar gap-2 px-row-x">
      <div class="min-w-0 flex-1"><div class="flex min-w-0 flex-1 items-center gap-0 sidebar-item">
        <div class="flex min-w-0 flex-1 justify-center">
          <button type="button" aria-label="Open profile menu" aria-haspopup="menu" data-size="lg">
            <span><img width="24" height="24"></span>
          </button>
        </div>
      </div></div>
      <div class="flex items-center empty:hidden gap-1 pe-row-x">
        <button type="button" aria-label="Usage" aria-haspopup="menu"
          data-color="secondary" data-variant="ghost" data-size="md">
          <span><svg width="20" height="20"></svg></span>
        </button>
      </div>
    </div></div>
  </div>
`;

function roleWindow(name) {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const createdElements = [];
  const state = {
    name,
    role: null,
    sideChatCount: 0,
    issueOpens: [],
    bindings: {
      '00000000-0000-4000-8000-000000000112': {
        thread_id: '00000000-0000-4000-8000-000000000112',
        title: '专员 #112｜双窗口角色适配',
        issue: 'https://github.com/felixlark/codex-plus/issues/112',
      },
    },
  };
  const document = {
    documentElement: {append() {}, dataset: {}},
    head: {append() {}},
    title: '专员 #112｜双窗口角色适配',
    body: {append() {}},
    addEventListener(type, listener) {
      documentListeners[type] ??= [];
      documentListeners[type].push(listener);
    },
    removeEventListener(type, listener) {
      for (const item of documentListeners[type] ?? []) {
        if (item === listener) documentListeners[type].splice(
          documentListeners[type].indexOf(item), 1
        );
      }
    },
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector.includes('data-sidebar-navigation-root')) {
        return [{querySelectorAll: () => []}];
      }
      return [];
    },
    addEventListener() {},
    createElement(tag) {
      const element = {
        tag,
        style: {},
        dataset: {},
        children: [],
        attributes: {},
        classList: {contains: () => false},
        setAttribute(key, value) { this.attributes[key] = value; },
        getAttribute(key) { return this.attributes[key] ?? null; },
        append(...items) { this.children.push(...items); },
        prepend(item) { this.children.unshift(item); },
        after() {},
        remove() {},
        closest: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        getBoundingClientRect: () => ({x: 0, y: 0, width: 20, height: 20}),
      };
      createdElements.push(element);
      return element;
    },
  };
  const documentListeners = {};
  const mutationListeners = [];
  document.addEventListener = (type, listener) => {
    documentListeners[type] ??= [];
    documentListeners[type].push(listener);
  };
  document.removeEventListener = (type, listener) => {
    for (const item of documentListeners[type] ?? []) {
      if (item === listener) documentListeners[type].splice(
        documentListeners[type].indexOf(item), 1
      );
    }
  };
  const globals = {
    crypto: {randomUUID: () => `${name}-${values.size + 1}`},
    localStorage: storage,
    sessionStorage: storage,
    location: {href: 'http://localhost/'},
    MutationObserver: class {
      constructor(callback) { mutationListeners.push(callback); }
      observe() {}
      disconnect() {}
    },
    navigator: {locks: null},
    setTimeout,
    clearTimeout,
    queueMicrotask,
    requestAnimationFrame: callback => setTimeout(callback, 0),
    atob: globalThis.atob,
    TextDecoder: globalThis.TextDecoder,
    MessageEvent: globalThis.MessageEvent,
    Event: globalThis.Event,
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
        this.defaultPrevented = false;
      }
      preventDefault() {
        this.defaultPrevented = true;
      }
    },
    Node: {ELEMENT_NODE: 1},
    MouseEvent: class MouseEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    electronBridge: {
      async sendMessageFromView(message) {
        const request = message.request;
        if (request.method === 'config/read') {
          queueMicrotask(() => globals.dispatchEvent(new globals.MessageEvent('message', {
            data: {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: {
                  layers: [{name: {type: 'user', file: '/Users/test/.codex/config.toml'}}],
                },
              },
            },
          })));
          return true;
        }
        const id = /([0-9a-f-]{36})\.json$/iu.exec(request.params?.path ?? '')?.[1] ?? '';
        const binding = id ? state.bindings[id] : null;
        const bytes = new TextEncoder().encode(JSON.stringify(binding ?? {}));
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        queueMicrotask(() => globals.dispatchEvent(new globals.MessageEvent('message', {
          data: {
            type: 'mcp-response',
            hostId: 'local',
            message: {
              id: request.id,
              ...(binding ? {result: {dataBase64: btoa(binary)}} : {
                error: {code: -32603, message: 'No such file or directory (os error 2)'},
              }),
            },
          },
        })));
        return true;
      },
      getInitialSidebarBootstrap: async () => null,
    },
    dispatchEvent() {},
    addEventListener(type, listener) {
      globals.listeners ??= {};
      (globals.listeners[type] ??= []).push(listener);
    },
    removeEventListener(type, listener) {
      for (const item of globals.listeners?.[type] ?? []) {
        if (item === listener) globals.listeners[type].splice(
          globals.listeners[type].indexOf(item), 1
        );
      }
    },
    Event: globalThis.Event,
    setInterval,
    clearInterval,
  };
  globals.window = globals;
  globals.document = document;
  globals.globalThis = globals;
  globals.__codexPlusAppServerAdapter = {
    status: () => ({installed: true, connected: true}),
    async request(method, params = {}) {
      if (method === 'config/read') {
        return {layers: [{name: {type: 'user', file: '/Users/test/.codex/config.toml'}}]};
      }
      if (method === 'fs/readFile') {
        const id = /([0-9a-f-]{36})\.json$/iu.exec(params.path ?? '')?.[1] ?? '';
        const entry = state.bindings[id];
        if (!entry) throw Object.assign(Error('missing'), {code: -32603, message: 'No such file or directory (os error 2)'});
        return {dataBase64: btoa(unescape(encodeURIComponent(JSON.stringify(entry))))};
      }
      throw new Error('unsupported');
    },
    dispose() {},
  };
  globals.dispatchDocument = event => {
    for (const listener of documentListeners[event?.type] ?? []) listener(event);
  };
  globals.triggerMutationObserver = () => {
    for (const listener of mutationListeners) listener([]);
  };
  globals.dispatchEvent = event => {
    for (const listener of globals.listeners?.[event?.type] ?? []) {
      listener(event);
    }
  };
  return {globals, document, state, storage, values, createdElements};
}

async function waitFor(probe, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

function addRecentsSection(page) {
  const list = {
    isConnected: true,
    dataset: {},
    attributes: {role: 'list', 'aria-hidden': 'false'},
    style: {
      display: '',
      setProperty(name, value) {
        if (name === 'display') this.display = value;
      },
      removeProperty(name) {
        if (name === 'display') this.display = '';
      },
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({
      x: 0,
      y: 0,
      width: 200,
      height: list.style.display === 'none' ? 0 : 100,
    }),
  };
  const section = {
    isConnected: true,
    dataset: {},
    attributes: {
      'data-app-action-sidebar-section': '',
      'data-app-action-sidebar-section-heading': 'Recents',
      'data-app-action-sidebar-section-collapsed': 'false',
    },
    innerText: 'Recents',
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({x: 0, y: 0, width: 200, height: 125}),
    querySelector(selector) {
      if (selector === '[data-app-action-sidebar-section-toggle]') {
        return toggle;
      }
      return null;
    },
    querySelectorAll(selector) {
      return selector === '[role="list"]' ? [list] : [];
    },
  };
  const toggle = {
    attributes: {
      'data-app-action-sidebar-section-toggle': '',
      'aria-expanded': 'true',
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    closest(selector) {
      if (selector === '[data-app-action-sidebar-section-toggle]') return this;
      return selector === '[data-app-action-sidebar-section]' ? section : null;
    },
  };
  const originalQuerySelectorAll = page.document.querySelectorAll;
  page.document.querySelectorAll = selector => {
    if (selector.includes('data-app-action-sidebar-section')) return [section];
    return originalQuerySelectorAll(selector);
  };
  page.globals.getComputedStyle = element => ({
    display: element.style?.display || 'block',
    visibility: 'visible',
    contentVisibility: 'auto',
    opacity: '1',
  });
  page.sectionFixture = {section, toggle, list};
  return page.sectionFixture;
}

function makeSection(heading, list) {
  const section = {
    isConnected: true,
    dataset: {},
    attributes: {
      'data-app-action-sidebar-section': '',
      'data-app-action-sidebar-section-heading': heading,
      'data-app-action-sidebar-section-collapsed': 'false',
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({x: 0, y: 0, width: 200, height: 20}),
    querySelector(selector) {
      return selector.includes('section-toggle') ? this.toggle : null;
    },
    querySelectorAll(selector) {
      return selector.includes('[role="list"]') ? [this.list] : [];
    },
  };
  const toggle = {
    attributes: {
      'data-app-action-sidebar-section-toggle': '',
      'aria-expanded': 'true',
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    closest(selector) {
      if (selector.includes('section-toggle')) return this;
      return selector.includes('section') ? section : null;
    },
  };
  section.toggle = toggle;
  section.list = list;
  return section;
}

function remountSectionList(section) {
  const nextList = makeListForTest();
  section.list = nextList;
  section.setAttribute('data-app-action-sidebar-section-collapsed', 'false');
  section.toggle.setAttribute('aria-expanded', 'true');
  return nextList;
}

function makeSectionTree(page, headings) {
  const sections = headings.map(heading => makeSection(heading, makeListForTest()));
  page.document.querySelectorAll = selector =>
    selector.includes('[data-app-action-sidebar-section]') ? sections : [];
  page.globals.getComputedStyle = element => ({
    display: element.style?.display || 'block',
    visibility: 'visible',
    contentVisibility: 'auto',
    opacity: '1',
  });
  return sections;
}

function makeListForTest() {
  const list = {
    isConnected: true,
    dataset: {},
    attributes: {'aria-hidden': 'false'},
    style: {
      display: '',
      setProperty(name, value) { if (name === 'display') this.display = value; },
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({
      x: 0, y: 0, width: 200,
      height: list.style.display === 'none' ? 0 : 100,
    }),
  };
  return list;
}

function emitDocumentClick(page, target) {
  let prevented = false;
  let stopped = false;
  page.globals.dispatchDocument({
    type: 'click',
    target,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });
  return {prevented, stopped};
}

function addProjectRow(page) {
  const list = {
    isConnected: true,
    dataset: {},
    attributes: {role: 'list', 'aria-hidden': 'false'},
    style: {
      display: '',
      setProperty(name, value) {
        if (name === 'display') this.display = value;
      },
      removeProperty(name) {
        if (name === 'display') this.display = '';
      },
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({
      x: 0,
      y: 0,
      width: 200,
      height: list.style.display === 'none' ? 0 : 100,
    }),
  };
  const row = {
    isConnected: true,
    dataset: {},
    attributes: {
      'data-app-action-sidebar-project-row': '',
      'data-app-action-sidebar-project-id': 'project-section',
      'data-app-action-sidebar-project-collapsed': 'false',
      'aria-expanded': 'true',
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({x: 0, y: 0, width: 200, height: 24}),
    closest(selector) {
      if (selector.includes('data-app-action-sidebar-project-row')) return this;
      return null;
    },
  };
  const action = {
    disabled: false,
    attributes: {
      'aria-label': 'Project actions for project',
    },
    getAttribute(key) { return this.attributes[key] ?? null; },
    closest(selector) {
      if (selector === 'button[aria-label]') return this;
      if (selector.startsWith('button, a, input')) return this;
      if (selector.includes('data-app-action-sidebar-project-row')) return row;
      return null;
    },
  };
  const originalQuerySelector = page.document.querySelector;
  let projectListAttached = true;
  page.document.querySelector = selector => {
    if (selector ===
        '[data-app-action-sidebar-project-list-id="project-section"]') {
      return projectListAttached ? list : null;
    }
    return originalQuerySelector(selector);
  };
  const originalQuerySelectorAll = page.document.querySelectorAll;
  page.document.querySelectorAll = selector => {
    if (selector ===
        '[data-app-action-sidebar-project-row]' +
        '[data-app-action-sidebar-project-id]') {
      return [row];
    }
    if (selector === '[data-sidebar-project-container-id]') {
      return [{
        getAttribute: key => key === 'data-sidebar-project-container-id'
          ? 'project:project-section'
          : null,
        querySelector: () => row,
      }];
    }
    return originalQuerySelectorAll(selector);
  };
  page.globals.getComputedStyle = element => ({
    display: element.style?.display || 'block',
    visibility: 'visible',
    contentVisibility: 'auto',
    opacity: '1',
  });
  page.detachProjectList = () => {
    projectListAttached = false;
  };
  page.attachProjectList = () => {
    projectListAttached = true;
  };
  page.projectList = list;
  page.projectFixture = {row, list, action};
  return page.projectFixture;
}

function addSideChatTab(page) {
  let closed = false;
  const closeButton = {
    click() {
      closed = true;
      page.state.sideChatCount = 0;
    },
  };
  const tab = {
    isConnected: true,
    parentElement: {
      querySelector(selector) {
        if (selector ===
            '[data-app-shell-tab-close-button="true"]' +
            '[aria-label^="Close Side chat"]') {
          return closeButton;
        }
        return null;
      },
    },
    getBoundingClientRect: () => ({
      x: 0,
      y: 0,
      width: 200,
      height: 28,
    }),
  };
  page.state.sideChatCount = 1;
  const originalQuerySelectorAll = page.document.querySelectorAll;
  page.document.querySelectorAll = selector => {
    if (selector === '[role="tab"][aria-label^="Side chat"]') {
      return closed ? [] : [tab];
    }
    return originalQuerySelectorAll(selector);
  };
  page.globals.getComputedStyle = () => ({
    display: 'block',
    visibility: 'visible',
  });
  return {
    tab,
    closeButton,
    isClosed: () => closed,
  };
}

function installRoleTask(page, {withBinding = true} = {}) {
  const threadId = '00000000-0000-4000-8000-000000000112';
  page.document.title = '专员 #112｜双窗口角色适配';
  page.globals.dispatchEvent = event => {
    for (const listener of page.globals.listeners?.[event?.type] ?? []) {
      listener(event);
    }
    if (event?.type === 'keydown') {
      event.preventDefault();
      page.state.sideChatCount += 1;
    }
  };
  page.globals.addEventListener = (type, listener) => {
    page.globals.listeners ??= {};
    (page.globals.listeners[type] ??= []).push(listener);
    if (type === 'keydown') page.state.keyListener = listener;
  };
  page.document.querySelectorAll = selector => {
    if (selector.includes('data-sidebar-navigation-root')) {
      return [{querySelectorAll: () => []}];
    }
    if (selector.includes('[role="tab"][aria-label^="Side chat"]')) {
      return Array.from({length: page.state.sideChatCount}, (_, index) => ({
        isConnected: true,
        getAttribute: () => `side-chat-${index + 1}`,
        getBoundingClientRect: () => ({x: 0, y: 0, width: 100, height: 30}),
      }));
    }
    return [];
  };
  page.globals.__codexPlusVisibleMainThreadIDs = () => [threadId];
  page.globals.getComputedStyle = () => ({
    display: 'block',
    visibility: 'visible',
    contentVisibility: 'auto',
    opacity: '1',
  });
  page.state.confirmNavigation = targetURL =>
    page.globals.__codexPlusSkill?.applyWindowRole() &&
    page.globals.__codexPlusRoleNavigationState?.()?.targetURL === targetURL;
  page.state.triggerSidePane = () => {
    page.state.keyListener?.({
      key: 't', code: 'KeyT', metaKey: true,
      bubbles: true, cancelable: true, defaultPrevented: false,
      preventDefault() {},
    });
  };
  if (!withBinding) delete page.state.bindings[threadId];
}

function execute(window) {
  const original = globalThis.MutationObserver;
  globalThis.MutationObserver = window.globals.MutationObserver;
  try {
  const keys = [
    'globalThis', 'window', 'document', 'location',
    'MutationObserver', 'KeyboardEvent', 'getComputedStyle',
  ];
    const values = [
      window.globals,
      window.globals,
      window.document,
      window.globals.location,
      window.globals.MutationObserver,
    window.globals.KeyboardEvent,
    window.globals.getComputedStyle ?? (() => ({
      display: 'block', visibility: 'visible',
      contentVisibility: 'auto', opacity: '1',
    })),
    ];
    const fn = new Function(...keys, `
      ${RUNTIME}
      return undefined;
    `);
    fn(...values);
    return window.globals.__codexPlusSkill;
  } finally {
    globalThis.MutationObserver = original;
  }
}

function setRole(window, value) {
  window.globals.__smartShadowCodexWindowRole = value;
  window.globals.dispatchEvent(new window.globals.Event('codex-plus-window-role'));
}

function roleStatus(window) {
  const status = window.globals.__codexPlusSkill?.status();
  if (!status) throw new Error('codexPlusSkill status missing');
  return status.windowRole ?? null;
}

test('role protocol accepts only strict secretary and supervisor bindings', () => {
  const secretary = roleWindow('secretary');
  secretary.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-secretary',
  };
  const first = execute(secretary);
  assert.equal(roleStatus(secretary).roleId, 'secretary-office');
  assert.equal(roleStatus(secretary).status, 'bound');
  assert.equal(secretary.document.documentElement.dataset.codexPlusWindowRole, 'secretary-office');
  const secretaryBadge = secretary.createdElements.find(
    element => element.dataset.codexPlusWindowRoleBadge === 'true',
  );
  assert.equal(secretaryBadge?.getAttribute('role'), 'img');
  assert.equal(secretaryBadge?.getAttribute('aria-label'), '秘书办公室');
  assert.equal(secretaryBadge?.getAttribute('aria-hidden'), null);
  assert.equal(secretaryBadge?.dataset.codexPlusWindowRoleId, 'secretary-office');
  assert.equal(secretaryBadge?.textContent, '秘');

  const supervisor = roleWindow('supervisor');
  supervisor.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'supervisor-specialist',
    windowBindingId: 'binding-supervisor',
  };
  const second = execute(supervisor);
  assert.equal(roleStatus(supervisor).roleId, 'supervisor-specialist');
  assert.equal(roleStatus(supervisor).status, 'bound');
  assert.equal(supervisor.document.documentElement.dataset.codexPlusWindowRole, 'supervisor-specialist');
  const supervisorBadge = supervisor.createdElements.find(
    element => element.dataset.codexPlusWindowRoleBadge === 'true',
  );
  assert.equal(
    supervisorBadge?.dataset.codexPlusWindowRoleId,
    'supervisor-specialist'
  );
  assert.equal(supervisorBadge?.textContent, '管');

  for (const invalid of [
    undefined,
    null,
    {schemaVersion: 1, roleId: 'secretary-office'},
    {schemaVersion: 2, roleId: 'secretary-office', windowBindingId: 'b'},
    {schemaVersion: 1, roleId: 'manager', windowBindingId: 'b'},
    {schemaVersion: 1, roleId: 'secretary-office', windowBindingId: ''},
  ]) {
    const page = roleWindow('invalid');
    page.globals.__smartShadowCodexWindowRole = invalid;
    execute(page);
    const status = roleStatus(page);
    assert.equal(status.status, 'invalid', JSON.stringify(invalid));
    assert.equal(status.roleId, null);
    assert.equal(page.document.documentElement.dataset.codexPlusWindowRole, undefined);
  }
});

test('role section click is local, intercepts native sharing, and persists', async () => {
  const page = roleWindow('section');
  const {section, toggle, list} = addRecentsSection(page);
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-section',
  };
  const skill = execute(page);
  await waitFor(() => roleStatus(page).sections.builtin?.recents === false);

  let prevented = false;
  let stopped = false;
  page.globals.dispatchDocument({
    type: 'click',
    target: toggle,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });

  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(
    section.getAttribute('data-app-action-sidebar-section-collapsed'),
    'true'
  );
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(list.style.display, 'none');
  assert.equal(roleStatus(page).sections.builtin.recents, true);
  assert.equal(skill.status().windowRole.roleId, 'secretary-office');
});

test('supervisor baseline fills an incomplete saved section snapshot', async () => {
  const page = roleWindow('supervisor-baseline');
  addRecentsSection(page);
  page.values.set(
    'codex-plus.window-role-sections.v1',
    JSON.stringify({
      'supervisor-specialist': {
        builtin: {},
      },
    }),
  );
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'supervisor-specialist',
    windowBindingId: 'binding-supervisor-baseline',
  };

  execute(page);
  await waitFor(() =>
    roleStatus(page).sections.builtin?.recents === false,
  );

  assert.deepEqual(
    JSON.parse(page.values.get('codex-plus.window-role-sections.v1'))[
      'supervisor-specialist'
    ],
    {
      builtin: {recents: false},
      project: {},
    },
  );
});

test('secretary first binding closes existing side chats once', async () => {
  const page = roleWindow('secretary-layout');
  const sideChat = addSideChatTab(page);
  page.values.set(
    'smart-shadow.initial-layout.secretary-office',
    'no-side-pane',
  );
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-secretary-layout',
  };

  execute(page);
  await waitFor(() =>
    roleStatus(page).initialization?.status === 'initialized',
  );

  assert.equal(sideChat.isClosed(), true);
  assert.equal(page.state.sideChatCount, 0);
  assert.deepEqual(roleStatus(page).initialization, {
    status: 'initialized',
    sidePane: 0,
  });
  const profile = JSON.parse(
    page.values.get('codex-plus.window-role.v1'),
  );
  assert.deepEqual(profile.roles['secretary-office'].layout, {
    initialized: true,
    sidePane: 0,
  });
});

test('project row isolation leaves row actions to the native menu', async () => {
  const page = roleWindow('project');
  const {row, list, action} = addProjectRow(page);
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-project',
  };
  execute(page);
  await waitFor(() =>
    roleStatus(page).sections.project?.['project-section'] === true,
  );

  let prevented = false;
  let stopped = false;
  page.globals.dispatchDocument({
    type: 'click',
    target: row,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });

  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(row.getAttribute('aria-expanded'), 'false');
  assert.equal(list.style.display, 'none');
  assert.equal(roleStatus(page).sections.project['project-section'], false);

  prevented = false;
  stopped = false;
  page.globals.dispatchDocument({
    type: 'click',
    target: action,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });

  assert.equal(prevented, false);
  assert.equal(stopped, false);
  assert.equal(row.getAttribute('aria-expanded'), 'false');
  assert.equal(list.style.display, 'none');
});

test('deferred section and project lists are restored after re-render and reload', async () => {
  const page = roleWindow('deferred-lists');
  const section = addRecentsSection(page);
  const project = addProjectRow(page);
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-deferred',
  };
  execute(page);
  await waitFor(() =>
    roleStatus(page).sections.builtin?.recents === false &&
    roleStatus(page).sections.project?.['project-section'] === true
  );

  page.globals.dispatchDocument({
    type: 'click',
    target: section.toggle,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  page.globals.dispatchDocument({
    type: 'click',
    target: project.row,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(roleStatus(page).sections.builtin.recents, true);
  assert.equal(roleStatus(page).sections.project['project-section'], false);

  page.globals.triggerMutationObserver();
  await waitFor(() => section.list.style.display === 'none');
  assert.equal(section.list.style.display, 'none');

  const reload = roleWindow('deferred-reload');
  reload.values = page.values;
  reload.globals.localStorage = page.globals.localStorage;
  reload.globals.__smartShadowCodexWindowRole =
    page.globals.__smartShadowCodexWindowRole;
  const restoredSection = addRecentsSection(reload);
  const restoredProject = addProjectRow(reload);
  execute(reload);
  await waitFor(() =>
    roleStatus(reload).sections.builtin?.recents === true &&
    roleStatus(reload).sections.project?.['project-section'] === false
  );
  await waitFor(() =>
    restoredSection.list.style.display === 'none' &&
    restoredProject.list.style.display === 'none'
  );
});

test('both roles keep four sections and a project independent across remote changes', async () => {
  const left = roleWindow('left-sections');
  const right = roleWindow('right-sections');
  const sharedStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); },
  };
  left.globals.localStorage = sharedStorage;
  right.globals.localStorage = sharedStorage;

  const headings = ['Pinned', 'Departments', 'Projects', 'Recents'];
  const makeList = () => {
    const list = {
    isConnected: true,
    dataset: {},
    attributes: {'aria-hidden': 'false'},
    style: {
      display: '',
      setProperty(name, value) { if (name === 'display') this.display = value; },
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    getBoundingClientRect: () => ({
      x: 0, y: 0, width: 200,
      height: list.style.display === 'none' ? 0 : 100,
    }),
    };
    return list;
  };
  const leftSections = headings.map(heading =>
    makeSection(heading, makeList())
  );
  const rightSections = headings.map(heading =>
    makeSection(heading, makeList())
  );
  left.document.querySelectorAll = selector =>
    selector.includes('[data-app-action-sidebar-section]')
      ? leftSections
      : [];
  right.document.querySelectorAll = selector =>
    selector.includes('[data-app-action-sidebar-section]')
      ? rightSections
      : [];

  left.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'left-sections-binding',
  };
  right.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'supervisor-specialist',
    windowBindingId: 'right-sections-binding',
  };
  execute(left);
  execute(right);
  await waitFor(() =>
    roleStatus(left).sections.builtin &&
    roleStatus(right).sections.builtin
  );

  for (const section of leftSections) {
    left.globals.dispatchDocument({
      type: 'click',
      target: section.toggle,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
  }
  for (const section of rightSections.slice().reverse()) {
    right.globals.dispatchDocument({
      type: 'click',
      target: section.toggle,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
  }
  assert.deepEqual(
    headings.map(heading => roleStatus(left).sections.builtin[heading.toLowerCase()]),
    [true, true, true, true]
  );
  assert.deepEqual(
    headings.map(heading => roleStatus(right).sections.builtin[heading.toLowerCase()]),
    [true, true, true, true]
  );

  rightSections[1].setAttribute('data-app-action-sidebar-section-collapsed', 'false');
  rightSections[1].toggle.setAttribute('aria-expanded', 'true');
  rightSections[1].list.style.setProperty('display', '', 'important');
  right.globals.triggerMutationObserver();
  await waitFor(() => rightSections[1].list.style.display === 'none');
  assert.equal(leftSections[1].list.style.display, 'none');
});

test('missing lists record intent and deferred remount restores real content', async () => {
  const page = roleWindow('missing-lists');
  const sections = makeSectionTree(page, ['Pinned', 'Departments', 'Projects', 'Recents']);
  const project = addProjectRow(page);
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-missing-lists',
  };
  execute(page);
  await waitFor(() =>
    Object.keys(roleStatus(page).sections.builtin).length === 4 &&
    typeof roleStatus(page).sections.project['project-section'] === 'boolean'
  );

  for (const section of sections) {
    section.list.style.setProperty('display', 'none', 'important');
    section.setAttribute('data-app-action-sidebar-section-collapsed', 'true');
    section.toggle.setAttribute('aria-expanded', 'false');
  }
  project.list.style.setProperty('display', 'none', 'important');
  project.row.setAttribute('aria-expanded', 'false');
  emitDocumentClick(page, project.row);
  await waitFor(() =>
    roleStatus(page).sections.project['project-section'] === true
  );

  page.detachProjectList();
  let stopped = false;
  page.globals.dispatchDocument({
    type: 'click',
    target: project.row,
    preventDefault() {},
    stopImmediatePropagation() { stopped = true; },
  });
  assert.equal(stopped, false);
  assert.equal(roleStatus(page).sections.project['project-section'], false);

  page.attachProjectList();
  page.projectList.style.setProperty('display', '', 'important');
  project.row.setAttribute('aria-expanded', 'true');
  page.globals.triggerMutationObserver();
  await waitFor(() => page.projectList.style.display === 'none');
  assert.equal(page.projectList.getAttribute('aria-hidden'), 'true');
});

test('four sections restore visible content after hidden list remount', async () => {
  for (const heading of ['Pinned', 'Departments', 'Projects', 'Recents']) {
    const page = roleWindow(`section-remount-${heading}`);
    let notify = null;
    page.globals.MutationObserver = class {
      constructor(callback) { this.callback = callback; }
      observe(node, options) {
        if (options.attributeFilter?.includes('data-codex-plus-role-expanded')) {
          notify = this.callback;
        }
      }
      disconnect() {}
    };
    const {section, toggle, list} = addRecentsSection(page);
    section.setAttribute('data-app-action-sidebar-section-heading', heading);
    page.globals.__smartShadowCodexWindowRole = {
      schemaVersion: 1,
      roleId: 'secretary-office',
      windowBindingId: `binding-${heading}`,
    };
    execute(page);
    const click = () => page.globals.dispatchDocument({
      type: 'click',
      target: toggle,
      preventDefault() {},
      stopImmediatePropagation() {},
    });

    click();
    assert.equal(list.style.display, 'none');
    const query = section.querySelectorAll;
    section.querySelectorAll = () => [];
    click();
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    section.querySelectorAll = query;
    notify?.([{type: 'childList'}]);
    await waitFor(() => list.style.display === '');
    assert.equal(list.getAttribute('aria-hidden'), 'false');
  }
});

test('two roles keep opposite section and project states across remount and reload', async () => {
  const headings = ['Pinned', 'Departments', 'Projects', 'Recents'];
  const left = roleWindow('left-opposite');
  const right = roleWindow('right-opposite');
  const sharedStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); },
  };
  left.globals.localStorage = sharedStorage;
  right.globals.localStorage = sharedStorage;
  const leftSections = makeSectionTree(left, headings);
  const rightSections = makeSectionTree(right, headings);
  const leftProject = addProjectRow(left);
  const rightProject = addProjectRow(right);
  left.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1, roleId: 'secretary-office',
    windowBindingId: 'left-opposite-binding',
  };
  right.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1, roleId: 'supervisor-specialist',
    windowBindingId: 'right-opposite-binding',
  };
  execute(left);
  execute(right);
  await waitFor(() =>
    headings.every(heading =>
      roleStatus(left).sections.builtin[heading.toLowerCase()] === false &&
      roleStatus(right).sections.builtin[heading.toLowerCase()] === false
    )
  );

  for (const section of rightSections) {
    emitDocumentClick(right, section.toggle);
  }
  await waitFor(() =>
    headings.every(heading =>
      roleStatus(left).sections.builtin[heading.toLowerCase()] === false &&
      roleStatus(right).sections.builtin[heading.toLowerCase()] === true
    )
  );

  for (const section of leftSections) {
    section.list.style.setProperty('display', 'none', 'important');
    section.setAttribute('data-app-action-sidebar-section-collapsed', 'true');
    section.toggle.setAttribute('aria-expanded', 'false');
  }
  for (const section of rightSections) {
    section.list.style.setProperty('display', '', 'important');
    section.setAttribute('data-app-action-sidebar-section-collapsed', 'false');
    section.toggle.setAttribute('aria-expanded', 'true');
  }
  for (const section of leftSections) section.querySelectorAll = () => [];
  for (const section of rightSections) section.querySelectorAll = () => [];
  for (const section of leftSections) emitDocumentClick(left, section.toggle);
  for (const section of rightSections) emitDocumentClick(right, section.toggle);
  for (const section of leftSections) {
    section.querySelectorAll = selector => selector.includes('[role="list"]') ? [section.list] : [];
  }
  for (const section of rightSections) {
    section.querySelectorAll = selector => selector.includes('[role="list"]') ? [section.list] : [];
  }
  left.globals.triggerMutationObserver();
  right.globals.triggerMutationObserver();
  await waitFor(() =>
    leftSections.every(section => section.list.style.display === '') &&
    rightSections.every(section => section.list.style.display === 'none')
  );

  left.detachProjectList();
  emitDocumentClick(left, leftProject.row);
  left.attachProjectList();
  left.projectList.style.setProperty('display', '', 'important');
  left.globals.triggerMutationObserver();
  await waitFor(() => left.projectList.style.display === 'none');
  assert.equal(rightProject.list.style.display, '');

  const reload = roleWindow('left-opposite-reload');
  reload.globals.localStorage = sharedStorage;
  reload.globals.__smartShadowCodexWindowRole =
    left.globals.__smartShadowCodexWindowRole;
  const reloadSections = makeSectionTree(reload, headings);
  const reloadProject = addProjectRow(reload);
  execute(reload);
  await waitFor(() =>
    reloadSections.every(section => section.list.style.display === '') &&
    reloadProject.list.style.display === 'none'
  );
});

test('repeated same-state redraws keep opposite role section visibility', async () => {
  const headings = ['Pinned', 'Departments', 'Projects', 'Recents'];
  const left = roleWindow('left-repeat-redraw');
  const right = roleWindow('right-repeat-redraw');
  const sharedStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); },
  };
  left.globals.localStorage = sharedStorage;
  right.globals.localStorage = sharedStorage;
  const leftSections = makeSectionTree(left, headings);
  const rightSections = makeSectionTree(right, headings);
  left.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1, roleId: 'secretary-office',
    windowBindingId: 'left-repeat-binding',
  };
  right.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1, roleId: 'supervisor-specialist',
    windowBindingId: 'right-repeat-binding',
  };
  execute(left);
  execute(right);
  await waitFor(() =>
    headings.every(heading =>
      roleStatus(left).sections.builtin[heading.toLowerCase()] === false &&
      roleStatus(right).sections.builtin[heading.toLowerCase()] === false
    )
  );

  for (const section of rightSections) {
    emitDocumentClick(right, section.toggle);
  }
  await waitFor(() =>
    headings.every(heading =>
      roleStatus(right).sections.builtin[heading.toLowerCase()] === true
    )
  );

  for (let round = 0; round < 4; round += 1) {
    const leftLists = leftSections.map((section, index) => index % 2 === 0
      ? remountSectionList(section)
      : section.list);
    const rightLists = rightSections.map((section, index) => index % 2 === 0
      ? remountSectionList(section)
      : section.list);
    for (const list of [...leftLists, ...rightLists]) {
      list.style.setProperty('display', '', 'important');
      list.setAttribute('aria-hidden', 'false');
    }
    for (const section of [...leftSections, ...rightSections]) {
      section.setAttribute('data-app-action-sidebar-section-collapsed', 'false');
      section.toggle.setAttribute('aria-expanded', 'true');
    }
    left.globals.triggerMutationObserver();
    right.globals.triggerMutationObserver();
    await waitFor(() => {
      const rightStatus = right.globals.__codexPlusRoleSectionStatus();
      if (rightStatus.guardGeneration < round + 1) return false;
      return leftLists.every(list => list.style.display === '') &&
        rightLists.every(list => list.style.display === 'none');
    });
    assert.equal(leftLists.every(list => list.getAttribute('aria-hidden') === 'false'), true);
    assert.equal(rightLists.every(list => list.getAttribute('aria-hidden') === 'true'), true);
  }
});

test('reused section nodes are restored after opposite redraws', async () => {
  const page = roleWindow('reused-nodes');
  const sections = makeSectionTree(page, ['Pinned', 'Departments', 'Projects', 'Recents']);
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-reused-nodes',
  };
  execute(page);
  await waitFor(() =>
    sections.every(section => roleStatus(page).sections.builtin[
      section.getAttribute('data-app-action-sidebar-section-heading').toLowerCase()
    ] === false)
  );

  for (const section of sections) emitDocumentClick(page, section.toggle);
  await waitFor(() =>
    sections.every(section => section.list.style.display === 'none')
  );

  for (let round = 0; round < 4; round += 1) {
    for (const section of sections) {
      section.list.style.setProperty('display', '', 'important');
      section.list.setAttribute('aria-hidden', 'false');
      section.setAttribute('data-app-action-sidebar-section-collapsed', 'false');
      section.toggle.setAttribute('aria-expanded', 'true');
    }
    const status = page.globals.__codexPlusRoleSectionStatus();
    page.globals.triggerMutationObserver();
    await waitFor(() =>
      page.globals.__codexPlusRoleSectionStatus().guardGeneration >
        status.guardGeneration
    );
    assert.equal(sections.every(section => section.list.style.display === 'none'), true);
    assert.equal(sections.every(section => section.list.getAttribute('aria-hidden') === 'true'), true);
  }
});

test('nested project lists do not churn while the parent section is hidden', async () => {
  const page = roleWindow('nested-project');
  const sections = makeSectionTree(page, ['Projects']);
  const section = sections[0];
  const nestedList = makeListForTest();
  nestedList.style.removeProperty = name => {
    if (name === 'display') nestedList.style.display = '';
  };
  const nestedContainer = {
    attributes: {'data-sidebar-project-container-id': 'project:demo'},
    dataset: {},
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    querySelector(selector) {
      return selector.includes('data-app-action-sidebar-project-row') ? nestedRow : null;
    },
  };
  const nestedRow = {
    attributes: {
      'data-app-action-sidebar-project-row': '',
      'data-app-action-sidebar-project-id': 'demo',
      'aria-expanded': 'true',
      'data-app-action-sidebar-project-collapsed': 'false',
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
  };
  nestedList.closest = selector => selector.includes('project-container')
    ? nestedContainer
    : null;
  section.closest = selector => selector.includes('[data-app-action-sidebar-section]')
    ? section
    : section.parentElement ?? null;
  Object.defineProperty(section, 'parentElement', {
    configurable: true,
    get: () => page.document.documentElement,
  });
  nestedContainer.querySelectorAll = selector =>
    selector.includes('[role="list"]') ? [nestedList] : [];
  section.setAttribute('data-app-action-sidebar-section-heading', 'Projects');
  section.toggle.setAttribute('aria-expanded', 'true');
  section.list.setAttribute('aria-hidden', 'false');
  section.list.querySelectorAll = () => [nestedContainer];
  page.document.querySelector = selector =>
    selector.includes('project-list-id="demo"') ? nestedList : null;
  page.document.querySelectorAll = selector => {
    if (selector.includes('[data-app-action-sidebar-section]')) return sections;
    if (selector.includes('data-sidebar-project-container-id')) return [nestedContainer];
    if (selector.includes('data-app-action-sidebar-project-row')) return [nestedRow];
    return [];
  };
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-nested-project',
  };
  execute(page);
  await waitFor(() =>
    roleStatus(page).sections.builtin.projects === false &&
    roleStatus(page).sections.project.demo === true
  );

  emitDocumentClick(page, section.toggle);
  await waitFor(() => section.list.style.display === 'none');
  const generation = page.globals.__codexPlusRoleSectionStatus().guardGeneration;
  for (let round = 0; round < 4; round += 1) {
    page.globals.triggerMutationObserver();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(
      page.globals.__codexPlusRoleSectionStatus().guardGeneration,
      generation,
    );
  }
  assert.equal(nestedRow.getAttribute('aria-expanded'), 'true');
  assert.equal(nestedList.style.display, '');

  emitDocumentClick(page, section.toggle);
  await waitFor(() => section.list.style.display === '');
  assert.equal(nestedRow.getAttribute('aria-expanded'), 'true');
  assert.equal(nestedList.style.display, '');
});

test('hidden section ancestry preserves role state without observer churn', async () => {
  const page = roleWindow('hidden-ancestry');
  const sections = makeSectionTree(page, ['Projects']);
  const section = sections[0];
  const container = {
    attributes: {'data-sidebar-project-container-id': 'project:hidden'},
    dataset: {},
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
    querySelector(selector) {
      return selector.includes('data-app-action-sidebar-project-row') ? row : null;
    },
  };
  const row = {
    attributes: {
      'data-app-action-sidebar-project-row': '',
      'data-app-action-sidebar-project-id': 'hidden',
      'aria-expanded': 'true',
      'data-app-action-sidebar-project-collapsed': 'false',
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return this.attributes[key] ?? null; },
  };
  const childList = makeListForTest();
  childList.closest = selector => selector.includes('project-container')
    ? container
    : null;
  container.querySelectorAll = selector =>
    selector.includes('[role="list"]') ? [childList] : [];
  let hidden = false;
  const hiddenAncestor = {
    getComputedStyle: () => ({display: hidden ? 'none' : 'block'}),
  };
  page.globals.getComputedStyle = element =>
    element === hiddenAncestor ? hiddenAncestor.getComputedStyle() : ({
      display: element.style?.display || 'block',
      visibility: 'visible',
      opacity: '1',
    });
  Object.defineProperty(section, 'parentElement', {
    configurable: true,
    get: () => hiddenAncestor,
  });
  section.closest = selector => selector.includes('[data-app-action-sidebar-section]')
    ? section
    : hiddenAncestor;
  page.document.querySelector = selector =>
    selector.includes('project-list-id="hidden"') ? childList : null;
  page.document.querySelectorAll = selector => {
    if (selector.includes('[data-app-action-sidebar-section]')) return sections;
    if (selector.includes('data-sidebar-project-container-id')) return [container];
    if (selector.includes('data-app-action-sidebar-project-row')) return [row];
    return [];
  };
  page.globals.__smartShadowCodexWindowRole = {
    schemaVersion: 1,
    roleId: 'secretary-office',
    windowBindingId: 'binding-hidden-ancestry',
  };
  execute(page);
  await waitFor(() =>
    roleStatus(page).sections.builtin.projects === false &&
    roleStatus(page).sections.project.hidden === true
  );

  hidden = true;
  const generation = page.globals.__codexPlusRoleSectionStatus().guardGeneration;
  for (let round = 0; round < 4; round += 1) {
    page.globals.triggerMutationObserver();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(
      page.globals.__codexPlusRoleSectionStatus().guardGeneration,
      generation,
    );
  }
  assert.equal(row.getAttribute('aria-expanded'), 'true');
  assert.equal(childList.style.display, '');

  hidden = false;
  page.globals.triggerMutationObserver();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(row.getAttribute('aria-expanded'), 'true');
  assert.equal(childList.style.display, '');
});
