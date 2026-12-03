import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const manifest = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, '../skill/manifest.json'),
    'utf8',
  ),
);
const RUNTIME = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../skill/runtime/codex-plus.js',
  ),
  'utf8',
).replaceAll(
  '"__CODEX_PLUS_VERSION__"',
  JSON.stringify(manifest.version),
);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MANAGED_SETTINGS_BUTTON = `<button type="button"
  data-smart-shadow-entry="settings" aria-label="Smart Shadow 设置"
  title="Smart Shadow 设置">
  <span><svg width="24" height="24"></svg></span>
</button>`;
const FIXTURE = `
  <nav data-app-navigation-rail="true">
    <div><div class="flex-col">
      <div class="tool-group">
        <button type="button" data-sidebar-destination="builtin:projects"
          data-color="secondary" data-variant="ghost">
          <span><svg width="20" height="20"></svg></span>
        </button>
      </div>
      ${MANAGED_SETTINGS_BUTTON}
      <button type="button" aria-haspopup="menu" data-size="regular">
        <span><img width="24" height="24"></span>
      </button>
    </div></div>
  </nav>
`;
const FIXTURE_WITHOUT_SETTINGS = FIXTURE.replace(
  MANAGED_SETTINGS_BUTTON,
  '',
);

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

async function launchRuntime(t) {
  assert.equal(existsSync(CHROME), true, `Chrome missing: ${CHROME}`);
  const server = http.createServer((_, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end('<!doctype html><html><head></head><body></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  const profile = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-skill-test-'));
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
  await wait(100);
  return {cdp, url};
}

test('Codex Plus Skill reuses one settings entry and disposes cleanly', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    globalThis.__smartShadowManagedWindow = {
      open() { globalThis.__settingsOpened = true; },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  const status = await cdp.evaluate(
    'JSON.stringify(globalThis.__codexPlusSkill.status())',
  );
  const parsed = JSON.parse(status);
  assert.equal(parsed.installed, true);
  assert.equal(parsed.version, manifest.version);
  assert.equal(parsed.phase, 'ready');
  assert.deepEqual(parsed.entries.sort(), ['settings', 'snake']);

  const settings = await cdp.evaluate(`(() => ({
    total: document.querySelectorAll(
      '[data-codex-plus-entry="settings"],[data-smart-shadow-entry="settings"]'
    ).length,
    managed: document.querySelectorAll(
      '[data-smart-shadow-entry="settings"]'
    ).length,
    duplicate: document.querySelectorAll(
      '[data-codex-plus-entry="settings"]'
    ).length,
  }))()`);
  assert.deepEqual(settings, {
    total: 1,
    managed: 1,
    duplicate: 0,
  });

  const game = await cdp.evaluate(`(() => {
    document.querySelector('[data-codex-plus-entry="snake"]').click();
    return {
      open: document.querySelector('#codex-plus-snake')?.open === true,
      phase: globalThis.__codexPlusSkill.status().game?.phase,
    };
  })()`);
  assert.equal(game.open, true);
  assert.equal(game.phase, 'ready');

  const disposed = await cdp.evaluate(`(() => {
    globalThis.__codexPlusSkill.dispose();
    return {
      runtime: Boolean(globalThis.__codexPlusSkill),
      entries: document.querySelectorAll('[data-codex-plus-entry]').length,
      managedSettings: document.querySelectorAll(
        '[data-smart-shadow-entry="settings"]'
      ).length,
      dialog: Boolean(document.querySelector('#codex-plus-snake')),
      style: Boolean(document.querySelector('style[data-codex-plus-skill]')),
    };
  })()`);
  assert.deepEqual(disposed, {
    runtime: false,
    entries: 0,
    managedSettings: 1,
    dialog: false,
    style: false,
  });
});

test('temporary settings fallback yields to the managed button', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE_WITHOUT_SETTINGS)};
    globalThis.__smartShadowManagedWindow = {
      open() { globalThis.__settingsOpened = true; },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  assert.equal(
    await cdp.evaluate(`document.querySelectorAll(
      '[data-codex-plus-entry="settings"]'
    ).length`),
    1,
  );

  await cdp.evaluate(`(async () => {
    const footer = document.querySelector(
      'nav[data-app-navigation-rail="true"] .flex-col'
    );
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.smartShadowEntry = 'settings';
    button.setAttribute('aria-label', 'Smart Shadow 设置');
    button.innerHTML = '<span><svg width="24" height="24"></svg></span>';
    footer.prepend(button);
    await new Promise(resolve => setTimeout(resolve, 120));
    return true;
  })()`);

  const result = await cdp.evaluate(`(() => ({
    total: document.querySelectorAll(
      '[data-codex-plus-entry="settings"],[data-smart-shadow-entry="settings"]'
    ).length,
    duplicate: document.querySelectorAll(
      '[data-codex-plus-entry="settings"]'
    ).length,
    entries: globalThis.__codexPlusSkill.status().entries.sort(),
  }))()`);
  assert.deepEqual(result, {
    total: 1,
    duplicate: 0,
    entries: ['settings', 'snake'],
  });
});

test('project new task waits until a thread exists, then opens split', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)} + \`
      <button id="start-project-chat" type="button"
        aria-label="Start new chat in Test"><span>New task</span></button>
      <nav aria-label="Home">
        <button id="home-thread" type="button" aria-label="Existing thread"
          style="display:block;width:180px;height:32px">Existing thread</button>
      </nav>
      <div id="thread-composer" contenteditable="true" role="textbox"
        aria-label="Work with Codex"
        style="display:block;width:600px;height:40px"></div>
    \`;
    globalThis.__autoSplitEvents = [];
    globalThis.__threadReady = false;
    window.addEventListener('keydown', event => {
      if (!event.metaKey || String(event.key).toLowerCase() !== 't') return;
      globalThis.__autoSplitEvents.push({
        ready: globalThis.__threadReady,
      });
      event.preventDefault();
      if (!globalThis.__threadReady) return;
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute(
        'aria-controls',
        'side-chat-panel-' + (document.querySelectorAll(
          '[role="tab"][aria-label^="Side chat"]'
        ).length + 1),
      );
      tab.setAttribute(
        'aria-label',
        'Side chat ' + (document.querySelectorAll(
          '[role="tab"][aria-label^="Side chat"]'
        ).length + 1),
      );
      tab.textContent = tab.getAttribute('aria-label');
      tab.style.cssText = 'display:block;width:160px;height:30px';
      document.body.append(tab);
    }, true);
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await cdp.evaluate(
    `document.querySelector('#start-project-chat').click()`,
  );
  await wait(1_000);
  const beforeThread = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(beforeThread.events, []);
  assert.equal(beforeThread.split.pending, true);

  await cdp.evaluate(`(() => {
    document.title = 'New task';
    document.querySelector('#thread-composer')
      .setAttribute('aria-label', 'Do anything');
    return true;
  })()`);
  await wait(350);

  const homeThread = JSON.parse(await cdp.evaluate(`(() => {
    const button = document.querySelector('#home-thread');
    const rect = button.getBoundingClientRect();
    return JSON.stringify({
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2,
    });
  })()`));
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: homeThread.x,
    y: homeThread.y,
    button: 'left',
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: homeThread.x,
    y: homeThread.y,
    button: 'left',
    clickCount: 1,
  });
  await wait(350);
  const afterNavigationClick = JSON.parse(await cdp.evaluate(`JSON.stringify(
    globalThis.__codexPlusSkill.status().newTaskSplit
  )`));
  assert.equal(afterNavigationClick.pending, true);

  await cdp.evaluate(`(() => {
    globalThis.__threadReady = true;
    document.querySelector('#thread-composer')
      .setAttribute('aria-label', 'Work with Codex');
    return true;
  })()`);
  await wait(1_600);
  const afterThread = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    tabs: document.querySelectorAll(
      '[role="tab"][aria-label^="Side chat"]'
    ).length,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(afterThread.events, [{ready: true}]);
  assert.equal(afterThread.tabs, 1);
  assert.equal(afterThread.split.pending, false);
  assert.equal(afterThread.split.lastResult, 'opened');

  await cdp.evaluate(
    `document.querySelector('#start-project-chat').click()`,
  );
  await wait(300);
  await cdp.evaluate(`(() => {
    document.title = 'Second task';
    document.querySelector('#thread-composer')
      .setAttribute('aria-label', 'Do anything');
    return true;
  })()`);
  await wait(350);
  await cdp.evaluate(`(() => {
    globalThis.__threadReady = true;
    document.querySelector('#thread-composer')
      .setAttribute('aria-label', 'Work with Codex');
    return true;
  })()`);
  await wait(1_600);

  const withExistingChat = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    tabs: [...document.querySelectorAll(
      '[role="tab"][aria-label^="Side chat"]'
    )].map(tab => tab.getAttribute('aria-label')),
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(withExistingChat.events, [{ready: true}, {ready: true}]);
  assert.deepEqual(withExistingChat.tabs, ['Side chat 1', 'Side chat 2']);
  assert.equal(withExistingChat.split.pending, false);
  assert.equal(withExistingChat.split.lastResult, 'opened');
  assert.equal(withExistingChat.split.last.attempts, 1);
});

test('department manager tasks open and reuse their Issue list tab', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)} + \`
      <div id="browser-tabs" role="tablist"></div>
      <div id="browser-pages"></div>
      <button id="side-chat-tab" type="button" role="tab"
        aria-label="Side chat" aria-selected="true">Side chat</button>
    \`;
    globalThis.__smartShadowManagedWindow = {
      open() {},
    };
    globalThis.__managerIssueOpens = [];
    globalThis.__managerIssueTabClicks = 0;
    globalThis.__browserTabSequence = 0;
    globalThis.__activateBrowserTab = tab => {
      for (const item of document.querySelectorAll(
        '#browser-tabs [role="tab"], #side-chat-tab'
      )) {
        item.setAttribute('aria-selected', 'false');
      }
      tab.setAttribute('aria-selected', 'true');
    };
    globalThis.__addBrowserTab = (url, label = 'github.com') => {
      const id = 'browser-tab-' + (++globalThis.__browserTabSequence);
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-label', label);
      tab.setAttribute('aria-selected', 'false');
      tab.addEventListener('click', () => {
        globalThis.__managerIssueTabClicks++;
        globalThis.__activateBrowserTab(tab);
      });
      const shell = document.createElement('div');
      shell.dataset.tabId = id;
      shell.append(tab);
      document.querySelector('#browser-tabs').append(shell);
      const webview = document.createElement('webview');
      webview.setAttribute(
        'data-browser-sidebar-browser-tab-id',
        id
      );
      webview.getURL = () => url;
      document.querySelector('#browser-pages').append(webview);
    };
    const nativeAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (!this.target) return nativeAnchorClick.call(this);
      globalThis.__managerIssueOpens.push({
        url: this.href,
        target: this.target,
        rel: this.rel,
      });
      globalThis.__addBrowserTab(this.href);
      globalThis.__activateBrowserTab(
        document.querySelector('#browser-tabs [role="tab"]')
      );
    };
    document.title = '主管｜业务部';
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.managerIssueTab?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().managerIssueTab,
    opens: globalThis.__managerIssueOpens,
    selected: document.querySelector(
      '#browser-tabs [role="tab"]'
    ).getAttribute('aria-selected'),
  })`));
  assert.equal(opened.status.department, '业务部');
  assert.equal(opened.status.repositoryPath, 'smart-shadow/Business');
  assert.equal(
    opened.status.url,
    'https://github.com/smart-shadow/Business/issues',
  );
  assert.deepEqual(opened.opens, [{
    url: 'https://github.com/smart-shadow/Business/issues',
    target: '_blank',
    rel: 'noopener noreferrer',
  }]);
  assert.equal(opened.selected, 'true');

  await cdp.evaluate(`(() => {
    document.title = '主管｜chat-type';
    return true;
  })()`);
  await waitFor(async () => await cdp.evaluate(
    'globalThis.__codexPlusSkill.status().managerIssueTab === null',
  ));
  assert.equal(
    JSON.parse(await cdp.evaluate('JSON.stringify(__managerIssueOpens)'))
      .length,
    1,
  );

  await cdp.evaluate(`(() => {
    document.querySelector('#side-chat-tab').setAttribute(
      'aria-selected',
      'true'
    );
    document.querySelector('#browser-tabs [role="tab"]').setAttribute(
      'aria-selected',
      'false'
    );
    globalThis.__managerIssueTabClicks = 0;
    document.title = '主管｜业务部';
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.managerIssueTab?.phase === 'switched';
  });
  const switched = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__managerIssueOpens.length,
    clicks: globalThis.__managerIssueTabClicks,
    selected: document.querySelector(
      '#browser-tabs [role="tab"]'
    ).getAttribute('aria-selected'),
  })`));
  assert.deepEqual(switched, {
    opens: 1,
    clicks: 1,
    selected: 'true',
  });
});
