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

const TIMELINE_THREAD = '11111111-1111-4111-8111-111111111111';
const TIMELINE_NEXT_THREAD = '99999999-9999-4999-8999-999999999999';
const TIMELINE_LONG_TURN = '22222222-2222-4222-8222-222222222222';
const TIMELINE_NEXT_TURN = '88888888-8888-4888-8888-888888888888';
const TIMELINE_SHORT_TURN = '33333333-3333-4333-8333-333333333333';
const TIMELINE_USER = '44444444-4444-4444-8444-444444444444';
const TIMELINE_CROSS_USER = '55555555-5555-4555-8555-555555555555';
const TIMELINE_SHORT_USER = '66666666-6666-4666-8666-666666666666';
const TIMELINE_AGENT_1 = '77777777-7777-4777-8777-777777777777';
const TIMELINE_AGENT_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TIMELINE_AGENT_3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TIMELINE_SHORT_AGENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TIMELINE_AGENT_ACTIVE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const TIMELINE_FIXTURE = `
  <div data-app-shell-focus-area="main">
    <div data-pip-anchor-host="codex-main-thread">
      <div data-above-composer-conversation-id="${TIMELINE_THREAD}"></div>
    </div>
    <div id="timeline-transcript" class="thread-scroll-container"
      style="height:300px;width:900px;overflow-y:auto;border:1px solid #ccc">
      <div data-content-search-turn-key="${TIMELINE_LONG_TURN}"
        id="timeline-long-turn" style="display:contents">
        <div class="turn-BAkky6">
          <div data-history-message-id="${TIMELINE_USER}">
            <div class="flex flex-col items-end gap-2">
              <h4 data-conversation-role="user">You said:You</h4>
              <div>普通用户消息</div>
              <span id="timeline-native-start" class="text-xs text-tertiary"
                title="Wednesday, December 2, 2026 at 08:00:00 GMT+8">08:00</span>
            </div>
          </div>
          <div id="timeline-long-spacer" style="height:700px"></div>
          <div data-history-message-id="${TIMELINE_CROSS_USER}">
            <div class="flex flex-col items-end gap-2">
              <h4 data-conversation-role="user">You said:You</h4>
              <div id="timeline-cross-message">Sent by ChatGPT from another chat</div>
            </div>
          </div>
          <div id="timeline-agent-1" data-response-update-host="local"
            data-response-update-thread="${TIMELINE_THREAD}"
            data-response-update-item="${TIMELINE_AGENT_1}">
            <h4 data-conversation-role="assistant">ChatGPT said:</h4>
            <div>助手中间正文一</div>
          </div>
          <div id="timeline-agent-2" data-response-update-host="local"
            data-response-update-thread="${TIMELINE_THREAD}"
            data-response-update-item="${TIMELINE_AGENT_2}">
            <h4 data-conversation-role="assistant">ChatGPT said:</h4>
            <div>助手中间正文二</div>
          </div>
          <div id="timeline-agent-3" data-response-update-host="local"
            data-response-update-thread="${TIMELINE_THREAD}"
            data-response-update-item="${TIMELINE_AGENT_3}">
            <h4 data-conversation-role="assistant">ChatGPT said:</h4>
            <div>助手最终正文</div>
            <div class="turn-action-controls">
              <span id="timeline-native-end" class="text-xs text-tertiary"
                title="Wednesday, December 2, 2026 at 08:03:20 GMT+8">08:03</span>
            </div>
          </div>
        </div>
      </div>
      <div data-content-search-turn-key="${TIMELINE_SHORT_TURN}"
        id="timeline-short-turn" style="display:contents">
        <div class="turn-BAkky6">
          <div data-history-message-id="${TIMELINE_SHORT_USER}">
            <div class="flex flex-col items-end gap-2">
              <h4 data-conversation-role="user">You said:You</h4>
              <div>短回合用户消息</div>
              <span class="text-xs text-tertiary"
                title="Wednesday, December 2, 2026 at 08:04:10 GMT+8">08:04</span>
            </div>
          </div>
          <div data-response-update-host="local"
            data-response-update-thread="${TIMELINE_THREAD}"
            data-response-update-item="${TIMELINE_SHORT_AGENT}">
            <h4 data-conversation-role="assistant">ChatGPT said:</h4>
            <div>短回合助手正文</div>
            <div class="turn-action-controls">
              <span class="text-xs text-tertiary"
                title="Wednesday, December 2, 2026 at 08:04:30 GMT+8">08:04</span>
            </div>
          </div>
        </div>
      </div>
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

async function prepareTimelinePage(cdp) {
  await resetPage(cdp);
  await cdp.evaluate(`(() => {
    document.documentElement.lang = 'en-US';
    document.body.innerHTML = ${JSON.stringify(TIMELINE_FIXTURE)};
    return true;
  })()`);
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

async function chooseTimeDisplay(cdp, value) {
  return await cdp.evaluate(`(() => {
    globalThis.__smartShadowManagedWindow.open();
    const host = document.querySelector('#smart-shadow-managed-window-panel');
    const select = host?.shadowRoot?.querySelector('[data-time-display]');
    select?.focus();
    if (select) {
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', {
        bubbles: true,
        composed: true,
      }));
    }
    return {
      found: Boolean(select),
      focused: host?.shadowRoot?.activeElement === select,
      value: select?.value ?? null,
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
  assert.equal(initial.version, 5);
  assert.deepEqual(initial.settings, {
    timeDisplay: 'datetime24',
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
      timeDisplay: (() => {
        const select = host.shadowRoot.querySelector('[data-time-display]');
        return {
          label: select?.getAttribute('aria-label'),
          value: select?.value,
          options: [...(select?.options ?? [])].map(option => option.textContent),
        };
      })(),
      rows: [...host.shadowRoot.querySelectorAll('[data-setting]')].map(button => ({
        label: button.getAttribute('aria-label'),
        checked: button.getAttribute('aria-checked'),
      })),
      hook: (() => {
        const button = host.shadowRoot.querySelector('[data-hook-toggle]');
        return {
          label: button?.getAttribute('aria-label'),
          checked: button?.getAttribute('aria-checked'),
          disabled: button?.disabled ?? null,
          status: host.shadowRoot.querySelector('.hook-status span')?.textContent,
        };
      })(),
    };
  })()`);
  assert.match(rendered.user, /^Dec 1, 2026, 16:04$/);
  assert.match(rendered.assistant, /^Dec 1, 2026, 16:05$/);
  assert.equal(rendered.assistantParentOpacity, '1');
  assert.equal(rendered.panelTitle, '设置');
  assert.equal(rendered.entryLabel, 'Smart Shadow 设置');
  assert.deepEqual(rendered.timeDisplay, {
    label: '时间显示',
    value: 'datetime24',
    options: [
      '跟随悬停',
      '时间（24 小时）',
      '日期 + 时间（24 小时）',
      '时间（12 小时）',
      '日期 + 时间（12 小时）',
    ],
  });
  assert.deepEqual(rendered.rows.map(row => row.label), [
    'Command+T 分屏',
    '主管优先排序',
  ]);
  assert.deepEqual(rendered.rows.map(row => row.checked), ['true', 'true']);
  assert.deepEqual(rendered.hook, {
    label: '收尾检查',
    checked: 'false',
    disabled: true,
    status: 'Codex 页面接口不可用',
  });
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

  const legacyCases = [
    {
      legacy: {alwaysVisible: false, showDate: false, use24Hour: false},
      expected: 'hover',
      user: /^16:04$/,
      parentOpacity: '0',
    },
    {
      legacy: {alwaysVisible: true, showDate: false, use24Hour: false},
      expected: 'time12',
      user: /^4:04\s*PM$/,
      parentOpacity: '1',
    },
    {
      legacy: {alwaysVisible: true, showDate: true, use24Hour: false},
      expected: 'datetime12',
      user: /^Dec 1, 2026, 4:04\s*PM$/,
      parentOpacity: '1',
    },
    {
      legacy: {alwaysVisible: true, showDate: false, use24Hour: true},
      expected: 'time24',
      user: /^16:04$/,
      parentOpacity: '1',
    },
    {
      legacy: {alwaysVisible: true, showDate: true, use24Hour: true},
      expected: 'datetime24',
      user: /^Dec 1, 2026, 16:04$/,
      parentOpacity: '1',
    },
  ];
  for (const {legacy, expected, user, parentOpacity} of legacyCases) {
    await preparePage(cdp);
    await cdp.evaluate(
      `localStorage.setItem(
        'smart-shadow.managed-codex-window.v1',
        ${JSON.stringify(JSON.stringify(legacy))},
      )`,
    );
    await install(cdp);
    status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
    assert.deepEqual(status.settings, {
      timeDisplay: expected,
      commandTSplit: true,
      roleSort: true,
    });
    assert.match(
      await cdp.evaluate(`document.querySelector('#user-time').textContent`),
      user,
    );
    assert.equal(
      await cdp.evaluate(
        `getComputedStyle(document.querySelector('#assistant-parent')).opacity`,
      ),
      parentOpacity,
    );
    assert.deepEqual(
      await cdp.evaluate(
        'JSON.parse(localStorage.getItem("smart-shadow.managed-codex-window.v1"))',
      ),
      {
        timeDisplay: expected,
        commandTSplit: true,
        roleSort: true,
      },
    );
  }

  await preparePage(cdp);
  await install(cdp);
  let selected = await chooseTimeDisplay(cdp, 'time12');
  assert.deepEqual(selected, {
    found: true,
    focused: true,
    value: 'time12',
    panelOpen: true,
  });
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.timeDisplay, 'time12');
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^4:04\s*PM$/,
  );
  assert.deepEqual(
    await cdp.evaluate(
      'JSON.parse(localStorage.getItem("smart-shadow.managed-codex-window.v1"))',
    ),
    {
      timeDisplay: 'time12',
      commandTSplit: true,
      roleSort: true,
    },
  );

  const modes = [
    ['hover', /^16:04$/, '0'],
    ['time24', /^16:04$/, '1'],
    ['datetime24', /^Dec 1, 2026, 16:04$/, '1'],
    ['time12', /^4:04\s*PM$/, '1'],
    ['datetime12', /^Dec 1, 2026, 4:04\s*PM$/, '1'],
  ];
  for (const [mode, user, parentOpacity] of modes) {
    selected = await chooseTimeDisplay(cdp, mode);
    assert.deepEqual(selected, {
      found: true,
      focused: true,
      value: mode,
      panelOpen: true,
    });
    await waitFor(async () => await cdp.evaluate(
      `document.querySelector('#user-time').textContent === ${
        JSON.stringify(
          mode === 'hover' || mode === 'time24'
            ? '16:04'
            : mode === 'time12'
              ? '4:04 PM'
              : mode === 'datetime24'
                ? 'Dec 1, 2026, 16:04'
                : 'Dec 1, 2026, 4:04 PM',
        )
      }`,
    ));
    assert.match(
      await cdp.evaluate(`document.querySelector('#user-time').textContent`),
      user,
    );
    assert.equal(
      await cdp.evaluate(
        `getComputedStyle(document.querySelector('#assistant-parent')).opacity`,
      ),
      parentOpacity,
    );
    status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
    assert.equal(status.settings.timeDisplay, mode);
  }

  selected = await chooseTimeDisplay(cdp, 'time24');
  assert.equal(selected.focused, true);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'ArrowDown',
    code: 'ArrowDown',
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 125,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'ArrowDown',
    code: 'ArrowDown',
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 125,
  });
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.timeDisplay, 'datetime24');

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 240,
    height: 600,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const narrow = await cdp.evaluate(`(() => {
    globalThis.__smartShadowManagedWindow.open();
    const host = document.querySelector('#smart-shadow-managed-window-panel');
    const panel = host.shadowRoot.querySelector('.panel');
    const select = host.shadowRoot.querySelector('[data-time-display]');
    const panelRect = panel.getBoundingClientRect();
    const selectRect = select.getBoundingClientRect();
    return {
      viewport: innerWidth,
      panelWidth: panelRect.width,
      selectWidth: selectRect.width,
      selectRight: selectRect.right,
      panelRight: panelRect.right,
      overflow: panel.scrollWidth - panel.clientWidth,
    };
  })()`);
  assert.equal(narrow.viewport, 240);
  assert.ok(narrow.panelWidth <= 208);
  assert.ok(narrow.selectWidth > 0);
  assert.ok(narrow.selectRight <= narrow.panelRight);
  assert.ok(narrow.overflow <= 0);
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  selected = await chooseTimeDisplay(cdp, 'time12');
  assert.equal(selected.value, 'time12');
  await cdp.send('Page.reload', {ignoreCache: true});
  await waitFor(async () => await cdp.evaluate('document.readyState === "complete"'));
  await waitFor(async () => await cdp.evaluate(
    'globalThis.__smartShadowManagedWindow?.version === 5',
  ));
  await setFixture(cdp);
  await wait(300);
  status = await cdp.evaluate('globalThis.__smartShadowManagedWindow.status()');
  assert.equal(status.settings.timeDisplay, 'time12');
  assert.equal(status.settings.roleSort, true);
  assert.match(
    await cdp.evaluate(`document.querySelector('#user-time').textContent`),
    /^4:04\s*PM$/,
  );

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
  await chooseTimeDisplay(cdp, 'time12');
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

test('managed Codex long-turn message times come from native item timestamps', {
  timeout: 60_000,
}, async t => {
  const cdp = await launchRuntime(t);
  await prepareTimelinePage(cdp);
  await installTimelineMock(cdp);
  const initial = await install(cdp);
  assert.equal(initial.version, 5);

  await waitFor(async () => await cdp.evaluate(
    `document.querySelectorAll('[data-smart-shadow-item-time]').length === 3`,
  ));
  const firstRender = JSON.parse(await cdp.evaluate(`JSON.stringify({
    badges: [...document.querySelectorAll(
      '[data-smart-shadow-item-time]'
    )].map(node => ({
      role: node.getAttribute('data-role'),
      text: node.querySelector('time')?.textContent,
      datetime: node.querySelector('time')?.getAttribute('datetime'),
      title: node.getAttribute('title'),
    })),
    shortCount: document.querySelectorAll(
      '#timeline-short-turn [data-smart-shadow-item-time]'
    ).length,
    status: globalThis.__smartShadowManagedWindow.status().messageTimes,
  })`));
  assert.deepEqual(
    firstRender.badges.map(({role, text}) => ({role, text})),
    [
      {role: 'user', text: 'Dec 2, 2026, 08:00'},
      {role: 'assistant', text: 'Dec 2, 2026, 08:01'},
      {role: 'assistant', text: 'Dec 2, 2026, 08:02'},
    ],
  );
  assert.match(firstRender.badges[1].datetime, /T00:01:20\.000Z$/);
  assert.match(firstRender.badges[1].title, /助手消息完成时间/);
  assert.equal(firstRender.shortCount, 0);
  assert.equal(firstRender.status.phase, 'ready');
  assert.equal(firstRender.status.itemTimes, 5);

  await cdp.evaluate(`(() => {
    const transcript = document.querySelector('#timeline-transcript');
    transcript.scrollTop = 300;
    transcript.dispatchEvent(new Event('scroll'));
    return true;
  })()`);
  await waitFor(async () => await cdp.evaluate(
    `document.querySelector('#smart-shadow-turn-time')
      ?.getAttribute('data-visible') === 'true'`,
  ));
  const overlay = JSON.parse(await cdp.evaluate(`JSON.stringify({
    text: document.querySelector('#smart-shadow-turn-time')?.textContent,
    title: document.querySelector('#smart-shadow-turn-time')?.title,
    rect: (() => {
      const node = document.querySelector('#smart-shadow-turn-time');
      const rect = node.getBoundingClientRect();
      return {x: rect.x, y: rect.y, w: rect.width, h: rect.height};
    })(),
  })`));
  assert.match(overlay.text, /回合时间/);
  assert.match(overlay.text, /Dec 2, 2026, 08:00/);
  assert.match(overlay.title, /回合时间/);
  assert.ok(overlay.rect.w > 0 && overlay.rect.h > 0);

  await chooseTimeDisplay(cdp, 'time24');
  await waitFor(async () => await cdp.evaluate(
    `document.querySelector(
      '[data-smart-shadow-item-time] time'
    )?.textContent === '08:00'`,
  ));
  assert.match(
    await cdp.evaluate(
      `document.querySelector('#smart-shadow-turn-time').textContent`,
    ),
    /08:00$/,
  );

  await chooseTimeDisplay(cdp, 'time12');
  await waitFor(async () => /8:00\s*AM/.test(
    await cdp.evaluate(
      `document.querySelector(
        '[data-smart-shadow-item-time] time'
      )?.textContent`,
    ),
  ));
  assert.match(
    await cdp.evaluate(
      `document.querySelector('#smart-shadow-turn-time').textContent`,
    ),
    /8:00\s*AM$/,
  );

  await chooseTimeDisplay(cdp, 'hover');
  await waitFor(async () => {
    const state = await cdp.evaluate(`(() => ({
      badge: getComputedStyle(document.querySelector(
        '[data-smart-shadow-item-time]'
      )).display,
      overlay: getComputedStyle(document.querySelector(
        '#smart-shadow-turn-time'
      )).display,
    }))()`);
    return state.badge === 'none' && state.overlay === 'none';
  });
  await chooseTimeDisplay(cdp, 'datetime24');
  await waitFor(async () => {
    const state = await cdp.evaluate(`(() => ({
      badge: getComputedStyle(document.querySelector(
        '[data-smart-shadow-item-time]'
      )).display,
      visible: document.querySelector('#smart-shadow-turn-time')
        .getAttribute('data-visible'),
    }))()`);
    return state.badge !== 'none' && state.visible === 'true';
  });

  await cdp.evaluate(`(() => {
    const pages = globalThis.__timelineMock.pages[
      ${JSON.stringify(TIMELINE_LONG_TURN)}
    ];
    pages[1].nextCursor = 'timeline-page-3';
    pages.push({
      data: [{
        turnId: ${JSON.stringify(TIMELINE_LONG_TURN)},
        item: {
          type: 'agentMessage',
          id: ${JSON.stringify(TIMELINE_AGENT_ACTIVE)},
        },
        startedAtMs: Date.parse('2026-12-02T00:05:00Z'),
        completedAtMs: null,
      }],
      nextCursor: null,
    });
    const turn = document.querySelector('#timeline-long-turn .turn-BAkky6');
    const message = document.createElement('div');
    message.id = 'timeline-agent-active';
    message.dataset.responseUpdateHost = 'local';
    message.dataset.responseUpdateThread = ${JSON.stringify(TIMELINE_THREAD)};
    message.dataset.responseUpdateItem = ${JSON.stringify(TIMELINE_AGENT_ACTIVE)};
    const heading = document.createElement('h4');
    heading.dataset.conversationRole = 'assistant';
    heading.textContent = 'ChatGPT said:';
    const copy = document.createElement('div');
    copy.textContent = '活跃回合新增正文';
    message.append(heading, copy);
    turn.append(message);
    return true;
  })()`);
  await waitFor(async () => await cdp.evaluate(
    `document.querySelectorAll('[data-smart-shadow-item-time]').length === 4`,
  ));
  assert.match(
    await cdp.evaluate(`document.querySelector(
      '#timeline-agent-active [data-smart-shadow-item-time] time'
    )?.textContent`),
    /08:05/,
  );
  assert.match(
    await cdp.evaluate(`document.querySelector(
      '#timeline-agent-active [data-smart-shadow-item-time]'
    )?.title`),
    /助手消息开始时间/,
  );
  assert.doesNotMatch(
    await cdp.evaluate(`document.querySelector(
      '#timeline-agent-active [data-smart-shadow-item-time] time'
    )?.textContent`),
    /1970/,
  );

  await cdp.evaluate(`(() => {
    document.querySelector('#timeline-agent-3')
      ?.setAttribute('data-final-response', 'true');
    const pages = globalThis.__timelineMock.pages[
      ${JSON.stringify(TIMELINE_LONG_TURN)}
    ];
    pages[2].data[0].completedAtMs = Date.parse('2026-12-02T00:06:00Z');
    document.querySelector('#timeline-long-turn .turn-BAkky6')
      .append(document.createElement('span'));
    return true;
  })()`);
  await waitFor(async () => await cdp.evaluate(
    `document.querySelector(
      '#timeline-agent-active [data-smart-shadow-item-time] time'
    )?.getAttribute('datetime') === '2026-12-02T00:06:00.000Z'`,
  ));
  assert.match(
    await cdp.evaluate(`document.querySelector(
      '#timeline-agent-active [data-smart-shadow-item-time]'
    )?.title`),
    /助手消息完成时间/,
  );

  await cdp.evaluate(`(() => {
    const turn = document.querySelector('#timeline-long-turn .turn-BAkky6');
    const message = document.createElement('div');
    message.id = 'timeline-missing-item';
    message.dataset.responseUpdateHost = 'local';
    message.dataset.responseUpdateThread = ${JSON.stringify(TIMELINE_THREAD)};
    message.dataset.responseUpdateItem = 'missing-item-without-time';
    const heading = document.createElement('h4');
    heading.dataset.conversationRole = 'assistant';
    heading.textContent = 'ChatGPT said:';
    const copy = document.createElement('div');
    copy.textContent = '没有逐条时间的目标';
    message.append(heading, copy);
    turn.append(message);
    return true;
  })()`);
  await wait(700);
  const requestCount = await cdp.evaluate(`globalThis.__timelineMock.calls
    .filter(call => call.turnId === ${JSON.stringify(TIMELINE_LONG_TURN)})
    .length`);
  await cdp.evaluate(`(() => {
    const turn = document.querySelector('#timeline-long-turn .turn-BAkky6');
    for (let index = 0; index < 12; index += 1) {
      const node = document.createElement('span');
      node.textContent = 'stream-' + index;
      turn.append(node);
    }
    return true;
  })()`);
  await wait(250);
  assert.equal(
    await cdp.evaluate(`globalThis.__timelineMock.calls
      .filter(call => call.turnId === ${JSON.stringify(TIMELINE_LONG_TURN)})
      .length`),
    requestCount,
  );
});

async function readHookPanel(cdp) {
  return await cdp.evaluate(`(() => {
    const root = document.querySelector(
      '#smart-shadow-managed-window-panel'
    )?.shadowRoot;
    const button = root?.querySelector('[data-hook-toggle]');
    return {
      label: button?.getAttribute('aria-label') ?? null,
      checked: button?.getAttribute('aria-checked') ?? null,
      disabled: button?.disabled ?? null,
      status: root?.querySelector('.hook-status span')?.textContent ?? null,
    };
  })()`);
}

async function clickHook(cdp) {
  return await cdp.evaluate(`(() => {
    const root = document.querySelector(
      '#smart-shadow-managed-window-panel'
    )?.shadowRoot;
    const button = root?.querySelector('[data-hook-toggle]');
    button?.click();
    return Boolean(button);
  })()`);
}

async function clickHookRefresh(cdp) {
  return await cdp.evaluate(`(() => {
    const root = document.querySelector(
      '#smart-shadow-managed-window-panel'
    )?.shadowRoot;
    const button = root?.querySelector('[data-hook-refresh]');
    button?.click();
    return Boolean(button);
  })()`);
}

async function waitForHookPhase(cdp, phase) {
  return await waitFor(async () => {
    const current = await cdp.evaluate(
      'globalThis.__smartShadowManagedWindow.status().hook.phase'
    );
    return current === phase ? current : null;
  });
}

async function installAppServerMock(cdp, options = {}) {
  const config = JSON.stringify(options);
  return await cdp.evaluate(`(() => {
    const initial = ${config};
    const mock = {
      disabled: Boolean(initial.disabled),
      calls: [],
      readError: initial.readError ?? null,
      writeError: initial.writeError ?? null,
      removeError: initial.removeError ?? null,
      ignoreWrite: Boolean(initial.ignoreWrite),
    };
    globalThis.__hookMock = mock;
    const respond = (request, result, error) => {
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mcp-response',
          hostId: 'local',
          message: error
            ? {id: request.id, error}
            : {id: request.id, result},
        },
        origin: window.location.origin,
        source: window,
      }));
    };
    globalThis.electronBridge = {
      getInitialSidebarBootstrap: () => ({
        catalogEntries: [
          {
            hostId: 'local',
            cwd: '/Users/Shared',
          },
          {
            hostId: 'local',
            cwd: '/Users/test/Projects/codex-plus',
          },
        ],
      }),
      sendMessageFromView: async message => {
        const request = message.request;
        mock.calls.push({
          method: request.method,
          path: request.params?.path ?? null,
        });
        if (request.method === 'config/read') {
          respond(request, {
            layers: [{
              name: {
                type: 'user',
                file: '/Users/test/.codex/config.toml',
              },
            }],
          });
          return;
        }
        if (request.method === 'fs/readFile') {
          if (mock.readError) {
            respond(request, null, {
              code: -32603,
              message: mock.readError,
            });
          } else if (mock.disabled) {
            respond(request, {
              dataBase64: btoa('2026-12-03T00:00:00.000Z'),
            });
          } else {
            respond(request, null, {
              code: -32603,
              message: 'No such file or directory (os error 2)',
            });
          }
          return;
        }
        if (request.method === 'fs/writeFile') {
          if (mock.writeError) {
            respond(request, null, {
              code: -32603,
              message: mock.writeError,
            });
          } else {
            if (!mock.ignoreWrite) mock.disabled = true;
            respond(request, {});
          }
          return;
        }
        if (request.method === 'fs/remove') {
          if (mock.removeError) {
            respond(request, null, {
              code: -32603,
              message: mock.removeError,
            });
          } else {
            if (!mock.ignoreWrite) mock.disabled = false;
            respond(request, {});
          }
          return;
        }
        respond(request, null, {
          code: -32603,
          message: 'unknown method',
        });
      },
    };
    globalThis.__hookMockBridge = globalThis.electronBridge;
    return true;
  })()`);
}

async function installTimelineMock(cdp) {
  return await cdp.evaluate(`(() => {
    const pages = {
      ${JSON.stringify(TIMELINE_LONG_TURN)}: [
        {
          data: [
            {
              turnId: ${JSON.stringify(TIMELINE_LONG_TURN)},
              item: {
                type: 'userMessage',
                id: ${JSON.stringify(TIMELINE_USER)},
              },
              startedAtMs: Date.parse('2026-12-02T00:00:00Z'),
              completedAtMs: Date.parse('2026-12-02T00:00:00Z'),
            },
            {
              turnId: ${JSON.stringify(TIMELINE_LONG_TURN)},
              item: {
                type: 'userMessage',
                id: ${JSON.stringify(TIMELINE_CROSS_USER)},
              },
              startedAtMs: Date.parse('2026-12-02T00:00:30Z'),
              completedAtMs: Date.parse('2026-12-02T00:00:30Z'),
            },
            {
              turnId: ${JSON.stringify(TIMELINE_LONG_TURN)},
              item: {
                type: 'agentMessage',
                id: ${JSON.stringify(TIMELINE_AGENT_1)},
              },
              startedAtMs: Date.parse('2026-12-02T00:01:00Z'),
              completedAtMs: Date.parse('2026-12-02T00:01:20Z'),
            },
          ],
          nextCursor: 'timeline-page-2',
        },
        {
          data: [
            {
              turnId: ${JSON.stringify(TIMELINE_LONG_TURN)},
              item: {
                type: 'agentMessage',
                id: ${JSON.stringify(TIMELINE_AGENT_2)},
              },
              startedAtMs: Date.parse('2026-12-02T00:02:00Z'),
              completedAtMs: Date.parse('2026-12-02T00:02:10Z'),
            },
            {
              turnId: ${JSON.stringify(TIMELINE_LONG_TURN)},
              item: {
                type: 'agentMessage',
                id: ${JSON.stringify(TIMELINE_AGENT_3)},
              },
              startedAtMs: Date.parse('2026-12-02T00:03:00Z'),
              completedAtMs: Date.parse('2026-12-02T00:03:20Z'),
            },
          ],
          nextCursor: null,
        },
      ],
      ${JSON.stringify(TIMELINE_SHORT_TURN)}: [{
        data: [
          {
            turnId: ${JSON.stringify(TIMELINE_SHORT_TURN)},
            item: {
              type: 'userMessage',
              id: ${JSON.stringify(TIMELINE_SHORT_USER)},
            },
            startedAtMs: Date.parse('2026-12-02T00:04:10Z'),
            completedAtMs: Date.parse('2026-12-02T00:04:10Z'),
          },
          {
            turnId: ${JSON.stringify(TIMELINE_SHORT_TURN)},
            item: {
              type: 'agentMessage',
              id: ${JSON.stringify(TIMELINE_SHORT_AGENT)},
            },
            startedAtMs: Date.parse('2026-12-02T00:04:20Z'),
            completedAtMs: Date.parse('2026-12-02T00:04:30Z'),
          },
        ],
        nextCursor: null,
      }],
    };
    const pageIndex = {};
    const calls = [];
    const respond = (request, result, error) => {
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mcp-response',
          hostId: 'local',
          message: error
            ? {id: request.id, error}
            : {id: request.id, result},
        },
        origin: window.location.origin,
        source: window,
      }));
    };
    globalThis.electronBridge = {
      sendMessageFromView: async message => {
        const request = message.request;
        calls.push({
          method: request.method,
          turnId: request.params?.turnId ?? null,
          cursor: request.params?.cursor ?? null,
        });
        if (request.method === 'thread/items/list') {
          const turnID = request.params?.turnId;
          const candidates = pages[turnID] ?? [{data: [], nextCursor: null}];
          if (!request.params?.cursor) pageIndex[turnID] = 0;
          const index = pageIndex[turnID] ?? 0;
          pageIndex[turnID] = index + 1;
          respond(
            request,
            candidates[Math.min(index, candidates.length - 1)]
          );
          return;
        }
        if (request.method === 'config/read') {
          respond(request, {
            layers: [{
              name: {
                type: 'user',
                file: '/Users/test/.codex/config.toml',
              },
            }],
          });
          return;
        }
        respond(request, null, {
          code: -32603,
          message: 'No such file or directory (os error 2)',
        });
      },
    };
    globalThis.__timelineMock = {pages, pageIndex, calls};
    return true;
  })()`);
}

test('managed Codex retries item times after a transient bridge failure', {
  timeout: 60_000,
}, async t => {
  const cdp = await launchRuntime(t);
  await prepareTimelinePage(cdp);
  await install(cdp);
  await waitFor(async () => {
    const status = await cdp.evaluate(
      'globalThis.__smartShadowManagedWindow.status().messageTimes',
    );
    return status.phase === 'partial';
  });
  await installTimelineMock(cdp);
  await cdp.evaluate('window.dispatchEvent(new Event("focus"))');
  await waitFor(async () => await cdp.evaluate(
    `document.querySelectorAll('[data-smart-shadow-item-time]').length === 3`,
  ));
  assert.equal(
    await cdp.evaluate(
      'globalThis.__smartShadowManagedWindow.status().messageTimes.phase',
    ),
    'ready',
  );
});

test('managed Codex hook control reads and writes host state', {timeout: 60_000}, async t => {
  const cdp = await launchRuntime(t);
  await preparePage(cdp);
  await installAppServerMock(cdp);

  const initial = await install(cdp);
  assert.equal(initial.hook.available, true);
  assert.equal(initial.hook.phase, 'unknown');
  await cdp.evaluate('globalThis.__smartShadowManagedWindow.open()');
  await waitForHookPhase(cdp, 'ready');
  assert.deepEqual(await readHookPanel(cdp), {
    label: '收尾检查',
    checked: 'true',
    disabled: false,
    status: '已开启',
  });
  assert.equal(
    await cdp.evaluate('globalThis.__smartShadowManagedWindow.status().hook.mode'),
    'closeout',
  );

  await clickHook(cdp);
  await waitForHookPhase(cdp, 'ready');
  assert.deepEqual(await readHookPanel(cdp), {
    label: '收尾检查',
    checked: 'false',
    disabled: false,
    status: '已关闭',
  });
  assert.deepEqual(await cdp.evaluate('globalThis.__hookMock.calls'), [
    {
      method: 'config/read',
      path: null,
    },
    {
      method: 'fs/readFile',
      path: '/Users/test/Library/Application Support/codex-turn-close-hook/disabled',
    },
    {
      method: 'fs/writeFile',
      path: '/Users/test/Library/Application Support/codex-turn-close-hook/disabled',
    },
    {
      method: 'fs/readFile',
      path: '/Users/test/Library/Application Support/codex-turn-close-hook/disabled',
    },
  ]);
  assert.equal(await cdp.evaluate('globalThis.__hookMock.disabled'), true);

  await clickHook(cdp);
  await waitForHookPhase(cdp, 'ready');
  assert.deepEqual(await readHookPanel(cdp), {
    label: '收尾检查',
    checked: 'true',
    disabled: false,
    status: '已开启',
  });
  assert.equal(await cdp.evaluate('globalThis.__hookMock.disabled'), false);

  await cdp.evaluate(`(() => {
    globalThis.__hookMock.writeError = 'permission denied';
    return true;
  })()`);
  await clickHook(cdp);
  await waitForHookPhase(cdp, 'error');
  const setFailure = await readHookPanel(cdp);
  assert.equal(setFailure.checked, 'true');
  assert.equal(setFailure.disabled, false);
  assert.match(setFailure.status, /切换收尾检查失败：permission denied/);
  assert.equal(await cdp.evaluate('globalThis.__hookMock.disabled'), false);

  await cdp.evaluate(`(() => {
    globalThis.__hookMock.writeError = null;
    globalThis.__hookMock.ignoreWrite = true;
    return true;
  })()`);
  await clickHook(cdp);
  await waitForHookPhase(cdp, 'error');
  const mismatch = await readHookPanel(cdp);
  assert.equal(mismatch.checked, 'true');
  assert.match(mismatch.status, /写入后读回不一致：期望关闭，实际开启/);

  await cdp.evaluate(`(() => {
    globalThis.__hookMock.ignoreWrite = false;
    globalThis.__hookMock.readError = 'cannot read';
    return true;
  })()`);
  await clickHookRefresh(cdp);
  await waitForHookPhase(cdp, 'error');
  const statusFailure = await readHookPanel(cdp);
  assert.equal(statusFailure.checked, 'false');
  assert.equal(statusFailure.disabled, true);
  assert.match(statusFailure.status, /读取收尾检查状态失败：cannot read/);

  await cdp.evaluate(`(() => {
    delete globalThis.electronBridge;
    return true;
  })()`);
  await clickHookRefresh(cdp);
  await waitForHookPhase(cdp, 'unavailable');
  assert.deepEqual(await readHookPanel(cdp), {
    label: '收尾检查',
    checked: 'false',
    disabled: true,
    status: 'Codex 页面接口不可用',
  });

  await cdp.evaluate(`(() => {
    globalThis.__hookMock.disabled = false;
    globalThis.__hookMock.readError = null;
    globalThis.electronBridge = globalThis.__hookMockBridge;
    globalThis.__smartShadowManagedWindow.close();
    globalThis.__hookMock.disabled = false;
    globalThis.__smartShadowManagedWindow.open();
    return true;
  })()`);
  await waitForHookPhase(cdp, 'ready');
  assert.deepEqual(await readHookPanel(cdp), {
    label: '收尾检查',
    checked: 'true',
    disabled: false,
    status: '已开启',
  });
});

test('managed Codex hook control targets the local hook flag', {timeout: 60_000}, async t => {
  const cdp = await launchRuntime(t);
  await preparePage(cdp);
  await installAppServerMock(cdp);
  const initial = await install(cdp);
  assert.equal(initial.hook.available, true);
  await cdp.evaluate('globalThis.__smartShadowManagedWindow.open()');
  await waitForHookPhase(cdp, 'ready');
  assert.equal((await readHookPanel(cdp)).checked, 'true');

  await clickHook(cdp);
  await waitForHookPhase(cdp, 'ready');
  assert.equal((await readHookPanel(cdp)).checked, 'false');
  const calls = await cdp.evaluate('globalThis.__hookMock.calls');
  assert.deepEqual(calls.map(call => call.method), [
    'config/read',
    'fs/readFile',
    'fs/writeFile',
    'fs/readFile',
  ]);
  assert.equal(
    calls.filter(call => call.method !== 'config/read').every(call =>
      call.path === '/Users/test/Library/Application Support/codex-turn-close-hook/disabled'
    ),
    true,
  );
});
