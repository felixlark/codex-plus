import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SCRIPT = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../skill/runtime/managed-codex-window.js',
  ),
  'utf8',
);
const DOCUMENT_SCRIPT = `(() => {
  const start = () => { ${SCRIPT}
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start, {once: true});
})()`;
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FIXTURE = `
  <nav data-app-navigation-rail="true">
    <div><div class="flex-col">
      <button type="button" aria-haspopup="menu" data-color="secondary"
        data-variant="ghost" data-size="regular">
        <span><svg width="24" height="24"></svg></span>
      </button>
    </div></div>
  </nav>
  <div id="messages">
    <span id="user-time" class="text-xs text-tertiary"
      title="Tuesday, December 1, 2026 at 16:04:22 GMT+8">16:04</span>
    <span id="assistant-parent" style="display:block;opacity:0">
      <span id="assistant-time" class="text-xs text-tertiary"
        title="Tuesday, December 1, 2026 at 16:05:01 GMT+8">16:05</span>
    </span>
    <time datetime="2026-12-01T08:06:00Z">4:06 PM</time>
  </div>
  <div role="list" aria-label="Chats in Test" style="display:flex;flex-direction:column">
    <div id="role-specialist" style="order:0">
      <button aria-label="专员 #3｜整理材料">专员 #3｜整理材料</button>
    </div>
    <div id="role-manager" style="order:1">
      <button aria-label="主管｜测试部">主管｜测试部</button>
    </div>
    <div id="role-plain" style="order:2">
      <button aria-label="临时项目讨论">临时项目讨论</button>
    </div>
  </div>
`;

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
    await wait(50);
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
        if (!this.pending.has(id)) return;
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
    response.end('<!doctype html><html lang="en-US"><head></head><body></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.equal(typeof address, 'object');
  const url = `http://127.0.0.1:${address.port}/`;

  const profile = mkdtempSync(path.join(os.tmpdir(), 'smart-shadow-managed-window-test-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-gpu',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-default-browser-check',
      '--no-first-run',
      '--remote-allow-origins=*',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      url,
    ],
    {
      env: {...process.env, TZ: 'Asia/Shanghai'},
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  );

  const activePort = path.join(profile, 'DevToolsActivePort');
  const port = await waitFor(() => {
    if (!existsSync(activePort)) return null;
    return Number(readFileSync(activePort, 'utf8').split('\n')[0]);
  });
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await response.json();
    return targets.find(value => value.type === 'page' && value.url.startsWith('http://127.0.0.1:'));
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
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: DOCUMENT_SCRIPT});
  await cdp.send('Page.navigate', {url});
  await waitFor(async () => await cdp.evaluate(
    `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`,
  ));
  return cdp;
}

async function resetPage(cdp) {
  await cdp.evaluate(`(() => {
    try { globalThis.__smartShadowManagedWindow?.dispose?.(); } catch {}
    localStorage.clear();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-smart-shadow-time-visible');
    delete globalThis.__smartShadowManagedWindow;
    return true;
  })()`);
}

async function preparePage(cdp) {
  await resetPage(cdp);
  await setFixture(cdp);
}

async function setFixture(cdp) {
  await cdp.evaluate(`(() => {
    document.documentElement.lang = 'en-US';
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    return true;
  })()`);
}

async function install(cdp) {
  return await cdp.evaluate(SCRIPT);
}

async function clickSetting(cdp, key) {
  return await cdp.evaluate(`(() => {
    globalThis.__smartShadowManagedWindow.open();
    const host = document.querySelector('#smart-shadow-managed-window-panel');
    const button = host?.shadowRoot?.querySelector('[data-setting="${key}"]');
    button?.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      composed: true,
    }));
    button?.click();
    return {
      found: Boolean(button),
      panelOpen: globalThis.__smartShadowManagedWindow.status().panelOpen,
    };
  })()`);
}

async function dispatchCommandT(cdp, repeat = false) {
  return await cdp.evaluate(`(() => {
    const event = new KeyboardEvent('keydown', {
      key: 't',
      code: 'KeyT',
      metaKey: true,
      repeat: ${repeat},
      bubbles: true,
      cancelable: true,
    });
    const dispatched = document.body.dispatchEvent(event);
    return {defaultPrevented: event.defaultPrevented, dispatched};
  })()`);
}

test('managed Codex window runtime', {timeout: 60_000}, async t => {
  const cdp = await launchRuntime(t);

  await preparePage(cdp);
  const initial = await install(cdp);
  assert.equal(initial.version, 3);
  assert.deepEqual(initial.settings, {
    alwaysVisible: true,
    showDate: true,
    use24Hour: true,
    commandTSplit: true,
    roleSort: true,
  });
  assert.equal(initial.entryVisible, true);
  assert.equal(initial.persistence, '已保存');
  let status;

  const rendered = await cdp.evaluate(`(() => {
    globalThis.__smartShadowManagedWindow.open();
    const host = document.querySelector('#smart-shadow-managed-window-panel');
    return {
      user: document.querySelector('#user-time').textContent,
      assistant: document.querySelector('#assistant-time').textContent,
      assistantParentOpacity: getComputedStyle(document.querySelector('#assistant-parent')).opacity,
      panelTitle: host.shadowRoot.querySelector('h2').textContent,
      entryLabel: document.querySelector('[data-smart-shadow-entry="settings"]')
        ?.getAttribute('aria-label'),
      rows: [...host.shadowRoot.querySelectorAll('[data-setting]')].map(button => ({
        label: button.getAttribute('aria-label'),
        checked: button.getAttribute('aria-checked'),
      })),
    };
  })()`);
  assert.match(rendered.user, /^Dec 1, 2026, 16:04$/);
  assert.match(rendered.assistant, /^Dec 1, 2026, 16:05$/);
  assert.equal(rendered.assistantParentOpacity, '1');
  assert.equal(rendered.panelTitle, '设置');
  assert.equal(rendered.entryLabel, 'Smart Shadow 设置');
  assert.deepEqual(rendered.rows.map(row => row.label), [
    '常显时间',
    '日期+时间',
    '24 小时制',
    'Command+T 分屏',
    '主管优先排序',
  ]);
  assert.deepEqual(rendered.rows.map(row => row.checked), ['true', 'true', 'true', 'true', 'true']);
  assert.deepEqual(
    await cdp.evaluate(`(() => ({
      manager: document.querySelector('#role-manager').style.order,
      specialist: document.querySelector('#role-specialist').style.order,
      plain: document.querySelector('#role-plain').style.order,
    }))()`),
    {manager: '0', specialist: '1', plain: '2'},
  );
  let toggled = await clickSetting(cdp, 'roleSort');
  assert.equal(toggled.found, true);
  assert.equal(toggled.panelOpen, true);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.roleSort, false);
  assert.deepEqual(
    await cdp.evaluate(`(() => ({
      manager: document.querySelector('#role-manager').style.order,
      specialist: document.querySelector('#role-specialist').style.order,
      plain: document.querySelector('#role-plain').style.order,
    }))()`),
    {manager: '1', specialist: '0', plain: '2'},
  );
  toggled = await clickSetting(cdp, 'roleSort');
  assert.equal(toggled.panelOpen, true);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.roleSort, true);

  await preparePage(cdp);
  await cdp.evaluate(`(() => {
    localStorage.setItem(
      'smart-shadow.managed-codex-window.v1',
      JSON.stringify({alwaysVisible: false, use24Hour: false}),
    );
    return true;
  })()`);
  await install(cdp);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.deepEqual(status.settings, {
    alwaysVisible: false,
    showDate: true,
    use24Hour: false,
    commandTSplit: true,
    roleSort: true,
  });
  assert.equal(
    await cdp.evaluate(`getComputedStyle(document.querySelector('#assistant-parent')).opacity`),
    '0',
  );
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^Dec 1, 2026, 4:04\s*PM$/,
  );

  await preparePage(cdp);
  await install(cdp);
  toggled = await clickSetting(cdp, 'showDate');
  assert.equal(toggled.found, true);
  assert.equal(toggled.panelOpen, true);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.showDate, false);
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^16:04$/,
  );
  assert.deepEqual(
    await cdp.evaluate('JSON.parse(localStorage.getItem("smart-shadow.managed-codex-window.v1"))'),
    {
      alwaysVisible: true,
      showDate: false,
      use24Hour: true,
      commandTSplit: true,
      roleSort: true,
    },
  );

  toggled = await clickSetting(cdp, 'use24Hour');
  assert.equal(toggled.found, true);
  assert.equal(toggled.panelOpen, true);
  await clickSetting(cdp, 'showDate');
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.showDate, true);
  assert.equal(status.settings.use24Hour, false);
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^Dec 1, 2026, 4:04\s*PM$/,
  );

  await install(cdp);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.deepEqual(status.settings, {
    alwaysVisible: true,
    showDate: true,
    use24Hour: false,
    commandTSplit: true,
    roleSort: true,
  });
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^Dec 1, 2026, 4:04\s*PM$/,
  );

  toggled = await clickSetting(cdp, 'showDate');
  assert.equal(toggled.panelOpen, true);
  assert.equal(
    await cdp.evaluate('globalThis.__smartShadowManagedWindow.settings.showDate'),
    false,
  );
  await cdp.send('Page.reload', {ignoreCache: true});
  await waitFor(async () => await cdp.evaluate('document.readyState === "complete"'));
  await waitFor(async () => await cdp.evaluate(
    'globalThis.__smartShadowManagedWindow?.version === 3',
  ));
  await setFixture(cdp);
  await wait(300);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.showDate, false);
  assert.equal(status.settings.use24Hour, false);
  assert.equal(status.settings.roleSort, true);
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^0?4:04\s*PM$/,
  );
  toggled = await clickSetting(cdp, 'showDate');
  assert.equal(toggled.panelOpen, true);
  toggled = await clickSetting(cdp, 'use24Hour');
  assert.equal(toggled.panelOpen, true);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.showDate, true);
  assert.equal(status.settings.use24Hour, true);
  assert.equal(status.settings.roleSort, true);

  const noSplit = await dispatchCommandT(cdp);
  assert.equal(noSplit.defaultPrevented, false);
  const repeatedWithoutSplit = await dispatchCommandT(cdp, true);
  assert.equal(repeatedWithoutSplit.defaultPrevented, true);

  await cdp.evaluate(`(() => {
    window.__smartShadowSplitClicks = 0;
    const container = document.createElement('div');
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-label', 'Side chat');
    tab.setAttribute('aria-controls', 'side-chat-panel');
    tab.setAttribute('aria-selected', 'true');
    tab.style.cssText = 'position:fixed;left:20px;top:20px;width:160px;height:30px';
    tab.addEventListener('click', () => { window.__smartShadowSplitClicks += 1; });
    container.append(tab);
    document.body.append(container);
    return true;
  })()`);
  await wait(80);

  const existingSplit = await dispatchCommandT(cdp);
  assert.equal(existingSplit.defaultPrevented, true);
  assert.equal(await cdp.evaluate('window.__smartShadowSplitClicks'), 1);

  const nativePrecreated = await cdp.evaluate(`(() => {
    const container = document.createElement('div');
    container.id = 'native-extra-tab';
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-label', 'Side chat 3');
    tab.setAttribute('aria-controls', 'side-chat-panel-3');
    tab.style.cssText = 'position:fixed;left:200px;top:20px;width:160px;height:30px';
    const close = document.createElement('button');
    close.setAttribute('aria-label', 'Close Side chat 3 tab');
    close.addEventListener('click', () => container.remove());
    container.append(tab, close);
    document.body.append(container);
    const event = new KeyboardEvent('keydown', {
      key: 't',
      code: 'KeyT',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  })()`);
  assert.equal(nativePrecreated, true);
  await wait(80);
  assert.equal(await cdp.evaluate(`document.querySelector('#native-extra-tab') === null`), true);

  for (let index = 0; index < 3; index += 1) {
    const repeated = await dispatchCommandT(cdp);
    assert.equal(repeated.defaultPrevented, true);
  }
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll('[role="tab"][aria-label^="Side chat"]').length`),
    1,
  );

  toggled = await clickSetting(cdp, 'commandTSplit');
  assert.equal(toggled.found, true);
  assert.equal(toggled.panelOpen, true);
  const passive = await dispatchCommandT(cdp);
  assert.equal(passive.defaultPrevented, false);

  await preparePage(cdp);
  await install(cdp);
  await cdp.evaluate(`(() => {
    window.__smartShadowOriginalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function () { throw new Error('quota denied'); };
    return true;
  })()`);
  await clickSetting(cdp, 'showDate');
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.persistence, '保存失败');
  assert.match(status.persistenceError, /quota denied/);
  const panelText = await cdp.evaluate(`(() => {
    globalThis.__smartShadowManagedWindow.open();
    return document.querySelector('#smart-shadow-managed-window-panel')
      .shadowRoot.querySelector('.status').textContent;
  })()`);
  assert.match(panelText, /保存失败：quota denied/);
  await cdp.evaluate(`(() => {
    Storage.prototype.setItem = window.__smartShadowOriginalSetItem;
    return true;
  })()`);
});
