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
const CURRENT_FIXTURE = `
  <div data-sidebar-navigation-root="true">
    <nav role="navigation"></nav>
    <div class="relative z-20 shrink-0"><div class="flex items-center h-toolbar gap-2 px-row-x">
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-1 items-center gap-0 sidebar-item">
          <div class="flex min-w-0 flex-1 justify-center">
            <button type="button" aria-label="Open profile menu"
              aria-haspopup="menu" data-size="lg">
              <span><img width="24" height="24"></span>
            </button>
          </div>
        </div>
      </div>
      <div class="flex items-center empty:hidden gap-1 pe-row-x">
        <button type="button" aria-label="Usage" aria-haspopup="menu"
          data-color="secondary" data-variant="ghost" data-size="md">
          <span><svg width="20" height="20"></svg></span>
        </button>
      </div>
    </div></div>
  </div>
`;

const CURRENT_FIXTURE_WITHOUT_USAGE = `
  <div data-sidebar-navigation-root="true">
    <nav role="navigation"></nav>
    <div class="relative z-20 shrink-0"><div class="flex items-center h-toolbar gap-2 px-row-x">
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-1 items-center gap-0 sidebar-item">
          <div class="flex min-w-0 flex-1 justify-center">
            <button type="button" aria-label="Open profile menu"
              aria-haspopup="menu" data-size="lg">
              <span><img width="24" height="24"></span>
            </button>
          </div>
        </div>
      </div>
    </div></div>
  </div>
`;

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

async function installIssueNavigationFixture(cdp, {
  title,
  threadId = null,
  mainThreadId = threadId,
  project = null,
  catalogCwd = '',
  binding = null,
  bindings = null,
  threadResponses = null,
  windowRoleAdapter = false,
}) {
  const resolvedCwd = catalogCwd || project?.path || '';
  await cdp.evaluate(`(() => {
    const project = ${JSON.stringify(project)};
    const threadId = ${JSON.stringify(threadId)};
    const mainThreadId = ${JSON.stringify(mainThreadId)};
    const bindings = ${JSON.stringify(bindings)};
    const threadResponses = ${JSON.stringify(threadResponses)};
    const windowRoleAdapter = ${JSON.stringify(windowRoleAdapter)};
    const roleBinding = ${JSON.stringify(binding)};
    document.body.innerHTML = ${JSON.stringify(FIXTURE)} + \`
      <div data-app-shell-focus-area="main" style="display:none">
        <div data-pip-anchor-host="codex-main-thread">
          <div data-above-composer-conversation-id="stale-hidden-thread"></div>
        </div>
      </div>
      <div id="root"></div>
      <button id="show-tabs" type="button" aria-label="Show tabs">Show tabs</button>
      <div id="right-panel-fixture" data-app-shell-focus-area="right-panel"
        style="display:none;min-height:32px">
        <button id="fixture-new-tab" type="button"
          aria-label="New tab">New tab</button>
        <div id="browser-tabs" role="tablist"
          data-app-shell-tab-strip-controller="right"
          style="display:none;min-height:32px"></div>
      </div>
      <div id="browser-pages"></div>
      <button id="side-chat-tab" type="button" role="tab"
        aria-label="Side chat" aria-selected="true">Side chat</button>
      <div id="project-fixture"></div>
    \`;
    if (mainThreadId) {
      const host = document.createElement('div');
      host.dataset.fixtureMainThread = '';
      host.dataset.pipAnchorHost = 'codex-main-thread';
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
      const marker = document.createElement('div');
      marker.dataset.aboveComposerConversationId = mainThreadId;
      host.append(marker);
      const area = document.createElement('div');
      area.dataset.appShellFocusArea = 'main';
      area.append(host);
      document.querySelector('#root').append(area);
    }
    if (project) {
      const section = document.createElement('section');
      section.innerHTML = \`
        <div id="project-container"
          data-sidebar-project-container-id="project:\${project.projectId}">
          <button id="project-header" type="button"
            data-app-action-sidebar-project-label="\${project.label}"
            data-app-action-sidebar-project-row
            aria-label="\${project.label}">\${project.label}</button>
          <div role="list">
            <div id="thread-row" data-sidebar-cycle-item
              data-app-action-sidebar-thread-row
              data-app-action-sidebar-thread-selected="true"
              data-app-action-sidebar-thread-id="local:\${threadId}"
              data-app-action-sidebar-thread-title="${title}"
              aria-label="${title}">${title}</div>
          </div>
        </div>
      \`;
      document.querySelector('#project-fixture').append(section);
      const header = document.querySelector('#project-header');
      header['__reactFiber$fixture'] = {
        memoizedProps: {group: project},
        return: null,
      };
    }
    globalThis.__smartShadowManagedWindow = {open() {}};
    globalThis.__issueNavigationOpens = [];
    globalThis.__issueNavigationTabClicks = 0;
    globalThis.__issueBindingCalls = [];
    globalThis.__showTabsClicks = 0;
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
        globalThis.__issueNavigationTabClicks++;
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
    document.querySelector('#show-tabs').addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      document.querySelector('#show-tabs').style.display = 'none';
      document.querySelector('#right-panel-fixture').style.display = 'block';
      document.querySelector('#browser-tabs').style.display = 'block';
    });
    const nativeAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (!this.target) return nativeAnchorClick.call(this);
      globalThis.__issueNavigationOpens.push({
        url: this.href,
        target: this.target,
        rel: this.rel,
      });
      const repository = new URL(this.href).pathname.split('/').filter(Boolean);
      const label = repository.at(-1) === 'issues'
        ? 'Issues · ' + repository.slice(0, 2).join('/')
        : 'Issue #' + repository.at(-1) + ' · ' +
          repository.slice(0, 2).join('/');
      globalThis.__addBrowserTab(this.href, label);
      globalThis.__activateBrowserTab(
        document.querySelector('#browser-tabs [role="tab"]')
      );
    };
    if (windowRoleAdapter) {
      globalThis.__codexPlusAppServerAdapter = {
        status: () => ({installed: true, connected: true}),
        async request(method, params = {}) {
          if (method === 'config/read') {
            return {
              layers: [{
                name: {type: 'user', file: '/Users/test/.codex/config.toml'},
              }],
            };
          }
          if (method === 'fs/readFile') {
            const requestedId =
              /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/iu
                .exec(params.path ?? '')?.[1]?.toLowerCase() ?? '';
            const entry = roleBinding;
            if (!entry) {
              throw Object.assign(
                new Error('missing binding'),
                {code: -32603, message: 'No such file or directory (os error 2)'},
              );
            }
            return {
              dataBase64: btoa(unescape(encodeURIComponent(JSON.stringify(entry)))),
            };
          }
          throw new Error('unsupported');
        },
        dispose() {},
      };
    }
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {
          catalogEntries: threadId && ${JSON.stringify(resolvedCwd)}
            ? [{
              threadId,
              displayTitle: ${JSON.stringify(title)},
              cwd: ${JSON.stringify(resolvedCwd)},
            }]
            : [],
          workspaceRootOptions: {labels: {}, roots: []},
        };
      },
      async sendMessageFromView(message) {
        const request = message.request;
        globalThis.__issueBindingCalls.push({
          method: request.method,
          path: request.params?.path ?? null,
        });
        const binding = ${JSON.stringify(binding)};
        const requestedThreadId =
          /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/iu
            .exec(request.params?.path ?? '')?.[1]?.toLowerCase() ?? '';
        const selectedBinding = bindings?.[requestedThreadId] ?? binding;
        let response;
        if (request.method === 'config/read') {
          response = {
            id: request.id,
            result: {
              layers: [{
                name: {
                  type: 'user',
                  file: '/Users/test/.codex/config.toml',
                },
              }],
            },
          };
        } else if (request.method === 'fs/readFile' && selectedBinding) {
          const bytes = new TextEncoder().encode(
            JSON.stringify(selectedBinding)
          );
          let binary = '';
          for (const byte of bytes) binary += String.fromCharCode(byte);
          response = {
            id: request.id,
            result: {dataBase64: btoa(binary)},
          };
        } else if (
          request.method === 'thread/read' &&
          threadResponses?.[request.params?.threadId]
        ) {
          response = {
            id: request.id,
            result: threadResponses[request.params.threadId],
          };
        } else {
          response = {
            id: request.id,
            error: {
              code: -32603,
              message: 'No such file or directory (os error 2)',
            },
          };
        }
        queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
          data: {type: 'mcp-response', hostId: 'local', message: response},
        })));
      },
    };
    document.title = ${JSON.stringify(title)};
    return true;
  })()`);
}

async function installFloatingProjectSpecialistRow(cdp, {
  title,
  rowThreadKey,
  project,
  fiberDepth = 45,
}) {
  await cdp.evaluate(`(() => {
    const row = document.createElement('div');
    row.setAttribute('data-sidebar-cycle-item', '');
    row.setAttribute('data-app-action-sidebar-thread-row', '');
    row.setAttribute('data-app-action-sidebar-thread-selected', 'true');
    if (${JSON.stringify(rowThreadKey)} !== null) {
      row.setAttribute(
        'data-app-action-sidebar-thread-id',
        ${JSON.stringify(rowThreadKey)}
      );
    }
    row.setAttribute(
      'data-app-action-sidebar-thread-title',
      ${JSON.stringify(title)}
    );
    row.setAttribute('aria-label', ${JSON.stringify(title)});

    let fiber = {
      memoizedProps: {group: ${JSON.stringify(project)}},
      return: null,
    };
    for (let depth = 0; depth < ${JSON.stringify(fiberDepth)}; depth += 1) {
      fiber = {memoizedProps: {}, return: fiber};
    }
    row.__reactFiber$fixture = fiber;
    document.body.append(row);
    return true;
  })()`);
}

async function installFloatingLinkedDepartmentSpecialistRow(cdp, {
  title,
  rowThreadKey,
  localProjectId,
  localProjectName,
  providerProjectId,
  rootPaths,
  orderedThreadIds,
}) {
  await cdp.evaluate(`(() => {
    const section = document.createElement('section');
    section.innerHTML = \`
      <div
        data-sidebar-project-container-id="project:${localProjectId}">
        <button
          data-sidebar-project-mode="chatgpt"
          data-sidebar-project-expandable="true"
          data-sidebar-linked-project-id="${localProjectId}"
          data-app-action-sidebar-project-id="${providerProjectId}"
          data-app-action-sidebar-project-label="${localProjectName}"
          data-app-action-sidebar-project-row
          aria-label="${localProjectName}">${localProjectName}</button>
        <div role="list">
          <div
            data-sidebar-cycle-item
            data-app-action-sidebar-thread-row
            data-app-action-sidebar-thread-selected="true"
            data-app-action-sidebar-thread-id="${rowThreadKey}"
            data-app-action-sidebar-thread-title="${title}"
            aria-label="${title}">${title}</div>
        </div>
      </div>
    \`;
    document.querySelector('#project-fixture').append(section);

    const original = globalThis.electronBridge
      .getInitialSidebarBootstrap.bind(globalThis.electronBridge);
    globalThis.electronBridge.getInitialSidebarBootstrap = async () => {
      const bootstrap = await original();
      return {
        ...bootstrap,
        globalStateEntries: [
          ...(bootstrap.globalStateEntries ?? []).filter(entry =>
            entry.key !== 'local-projects' &&
            entry.key !== 'sidebar-project-thread-orders'
          ),
          {
            key: 'local-projects',
            value: {
              [${JSON.stringify(localProjectId)}]: {
                id: ${JSON.stringify(localProjectId)},
                name: ${JSON.stringify(localProjectName)},
                rootPaths: ${JSON.stringify(rootPaths)},
                chatGptBacking: {
                  projectId: ${JSON.stringify(providerProjectId)},
                },
              },
            },
          },
          {
            key: 'sidebar-project-thread-orders',
            value: {
              [${JSON.stringify(localProjectId)}]: {
                threadIds: ${JSON.stringify(orderedThreadIds)},
              },
            },
          },
        ],
      };
    };
    return true;
  })()`);
}

async function switchToActivityTask(cdp, {
  title,
  threadId,
  mainThreadId = threadId,
  preserveRows = false,
  dispatchRoute = true,
  replaceMainThreadAfterClick = false,
}) {
  await cdp.evaluate(`(() => {
    if (!${JSON.stringify(preserveRows)}) {
      document.querySelector('#project-fixture')?.replaceChildren();
    }
    for (const node of document.querySelectorAll(
      '[data-fixture-activity-task]'
    )) node.remove();
    const installMainThread = id => {
      document.querySelector('[data-fixture-main-thread]')?.remove();
      if (!id) return;
      const host = document.createElement('div');
      host.dataset.fixtureMainThread = '';
      host.dataset.pipAnchorHost = 'codex-main-thread';
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
      const marker = document.createElement('div');
      marker.dataset.aboveComposerConversationId = id;
      host.append(marker);
      const area = document.createElement('div');
      area.dataset.appShellFocusArea = 'main';
      area.append(host);
      document.querySelector('#root').append(area);
    };
    if (!${JSON.stringify(replaceMainThreadAfterClick)}) {
      installMainThread(${JSON.stringify(mainThreadId)});
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.slot = 'thread-summary-panel-item-button';
    button.dataset.fixtureActivityTask = '';
    const label = document.createElement('span');
    label.dataset.slot = 'thread-summary-panel-item-label';
    label.textContent = ${JSON.stringify(title)};
    button.append(label);
    button['__reactFiber$fixture'] = {
      memoizedProps: {
        task: {
          id: ${JSON.stringify(threadId)},
          kind: 'codex',
          target: 'local',
        },
      },
      return: null,
    };
    document.body.append(button);
    document.title = ${JSON.stringify(title)};
    if (${JSON.stringify(replaceMainThreadAfterClick)}) {
      button.addEventListener('click', () => {
        setTimeout(
          () => installMainThread(${JSON.stringify(mainThreadId)}),
          0
        );
      }, {once: true});
    }
    if (${JSON.stringify(dispatchRoute)}) {
      window.dispatchEvent(new Event('popstate'));
    } else {
      button.click();
    }
    return true;
  })()`);
}

async function installRightPanelThread(cdp, {
  threadId,
  title,
  content = '保留的右栏内容',
}) {
  await cdp.evaluate(`(() => {
    document.querySelector('[data-fixture-right-panel]')?.remove();
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'right-panel';
    area.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const panel = document.createElement('div');
    panel.dataset.fixtureRightPanel = '';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-label', ${JSON.stringify(title)});
    panel.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const host = document.createElement('div');
    host.dataset.fixtureRightPanelThread = '';
    host.dataset.pipAnchorHost = 'codex-main-thread';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const marker = document.createElement('div');
    marker.dataset.aboveComposerConversationId = ${JSON.stringify(threadId)};
    const copy = document.createElement('p');
    copy.dataset.fixtureRightPanelContent = '';
    copy.textContent = ${JSON.stringify(content)};
    host.append(marker);
    panel.append(host, copy);
    area.append(panel);
    document.querySelector('#root').append(area);
    return true;
  })()`);
}

async function installDelayedBrowserTabBehavior(cdp, {
  finalURL,
  finalLabel,
  unrelatedAfterMs = null,
  urlReadableAtNavigation = false,
}) {
  await cdp.evaluate(`(() => {
    const nativeAnchorClick = HTMLAnchorElement.prototype.click;
    globalThis.__delayedTabSequence ??= 0;
    HTMLAnchorElement.prototype.click = function() {
      if (!this.target) return nativeAnchorClick.call(this);
      const openedURL = this.href;
      globalThis.__issueNavigationOpens.push({
        url: openedURL,
        target: this.target,
        rel: this.rel,
      });
      const id = 'browser-tab-delayed-' + (++globalThis.__delayedTabSequence);
      const navigation = {
        tabId: id,
        eventAt: null,
        eventURL: null,
        finalURL: null,
        navigate: null,
      };
      globalThis.__delayedTabNavigation = navigation;
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-label', 'github.com');
      tab.setAttribute('aria-selected', 'false');
      tab.addEventListener('click', () => {
        globalThis.__issueNavigationTabClicks++;
        globalThis.__activateBrowserTab(tab);
      });
      const shell = document.createElement('div');
      shell.dataset.tabId = id;
      shell.append(tab);
      document.querySelector('#browser-tabs').append(shell);
      globalThis.__activateBrowserTab(tab);
      if (${JSON.stringify(unrelatedAfterMs)} !== null) {
        setTimeout(() => {
          const unrelatedID =
            'browser-tab-unrelated-' + (++globalThis.__delayedTabSequence);
          const unrelated = document.createElement('button');
          unrelated.type = 'button';
          unrelated.setAttribute('role', 'tab');
          unrelated.setAttribute('aria-label', 'Unrelated');
          unrelated.setAttribute('aria-selected', 'false');
          const unrelatedShell = document.createElement('div');
          unrelatedShell.dataset.tabId = unrelatedID;
          unrelatedShell.append(unrelated);
          document.querySelector('#browser-tabs').append(unrelatedShell);
        }, ${JSON.stringify(unrelatedAfterMs)});
      }
      setTimeout(() => {
        const webview = document.createElement('webview');
        webview.setAttribute(
          'data-browser-sidebar-browser-tab-id',
          id
        );
        let finalURL =
          ${JSON.stringify(urlReadableAtNavigation)} ? openedURL : '';
        let ready = ${JSON.stringify(urlReadableAtNavigation)};
        let loadingMainFrame = true;
        webview.getURL = () => {
          if (!ready) throw new Error('webview-not-ready');
          return finalURL;
        };
        webview.isLoadingMainFrame = () => loadingMainFrame;
        document.querySelector('#browser-pages').append(webview);
        let firstLoadTimer = null;
        setTimeout(() => {
          const event = new Event('did-start-navigation');
          Object.defineProperties(event, {
            url: {value: openedURL},
            isMainFrame: {value: true},
          });
          navigation.eventAt = performance.now();
          navigation.eventURL = openedURL;
          webview.dispatchEvent(event);
        }, 50);
        firstLoadTimer = setTimeout(() => {
          finalURL = ${JSON.stringify(finalURL)};
          ready = true;
          navigation.finalURL = finalURL;
          tab.setAttribute('aria-label', ${JSON.stringify(finalLabel)});
          if (
            ${JSON.stringify(urlReadableAtNavigation)} &&
            finalURL !== openedURL
          ) {
            const redirect = new Event('did-redirect-navigation');
            Object.defineProperties(redirect, {
              url: {value: finalURL},
              isMainFrame: {value: true},
            });
            webview.dispatchEvent(redirect);
            const navigate = new Event('did-navigate');
            Object.defineProperties(navigate, {
              url: {value: finalURL},
              isMainFrame: {value: true},
            });
            webview.dispatchEvent(navigate);
            const start = new Event('did-start-navigation');
            Object.defineProperties(start, {
              url: {value: finalURL},
              isMainFrame: {value: true},
            });
            webview.dispatchEvent(start);
            const inPage = new Event('did-navigate-in-page');
            Object.defineProperties(inPage, {
              url: {value: finalURL},
              isMainFrame: {value: true},
            });
            webview.dispatchEvent(inPage);
          }
          loadingMainFrame = false;
          webview.dispatchEvent(new Event('did-stop-loading'));
        }, 1_000);
        navigation.navigate = (nextURL, nextLabel) => {
          clearTimeout(firstLoadTimer);
          finalURL = nextURL;
          ready = true;
          loadingMainFrame = true;
          tab.setAttribute('aria-label', nextLabel);
          const event = new Event('did-start-navigation');
          Object.defineProperties(event, {
            url: {value: nextURL},
            isMainFrame: {value: true},
          });
          webview.dispatchEvent(event);
          loadingMainFrame = false;
          webview.dispatchEvent(new Event('did-stop-loading'));
        };
      }, 100);
    };
    return true;
  })()`);
}

async function installCompletedBrowserTabBehavior(cdp, {
  loadedURL,
  loadedLabel,
}) {
  await cdp.evaluate(`(() => {
    const nativeAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      if (!this.target) return nativeAnchorClick.call(this);
      const openedURL = this.href;
      globalThis.__issueNavigationOpens.push({
        url: openedURL,
        target: this.target,
        rel: this.rel,
      });
      const id =
        'browser-tab-completed-' + (++globalThis.__browserTabSequence);
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-label', ${JSON.stringify(loadedLabel)});
      tab.setAttribute('aria-selected', 'false');
      tab.addEventListener('click', () => {
        globalThis.__issueNavigationTabClicks++;
        globalThis.__activateBrowserTab(tab);
      });
      const shell = document.createElement('div');
      shell.dataset.tabId = id;
      shell.append(tab);
      document.querySelector('#browser-tabs').append(shell);
      globalThis.__activateBrowserTab(tab);

      const webview = document.createElement('webview');
      webview.setAttribute(
        'data-browser-sidebar-browser-tab-id',
        id
      );
      let currentURL = ${JSON.stringify(loadedURL)};
      let loadingMainFrame = false;
      webview.getURL = () => currentURL;
      webview.isLoadingMainFrame = () => loadingMainFrame;
      document.querySelector('#browser-pages').append(webview);

      const start = new Event('did-start-navigation');
      Object.defineProperties(start, {
        url: {value: openedURL},
        isMainFrame: {value: true},
      });
      webview.dispatchEvent(start);
      webview.dispatchEvent(new Event('did-stop-loading'));

      globalThis.__completedTabNavigation = {
        navigate(nextURL, nextLabel) {
          currentURL = nextURL;
          loadingMainFrame = true;
          tab.setAttribute('aria-label', nextLabel);
          const event = new Event('did-start-navigation');
          Object.defineProperties(event, {
            url: {value: nextURL},
            isMainFrame: {value: true},
          });
          webview.dispatchEvent(event);
          loadingMainFrame = false;
          webview.dispatchEvent(new Event('did-stop-loading'));
        },
      };
    };
    return true;
  })()`);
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
  await waitFor(async () => await cdp.evaluate(
    `document.querySelectorAll(
      '[data-codex-plus-entry="settings"],[data-smart-shadow-entry="settings"]'
    ).length === 1`,
  ));
  await wait(120);

  const status = await cdp.evaluate(
    'JSON.stringify(globalThis.__codexPlusSkill.status())',
  );
  const parsed = JSON.parse(status);
  assert.equal(parsed.installed, true);
  assert.equal(parsed.version, manifest.version);
  assert.equal(parsed.phase, 'ready');
  assert.deepEqual(parsed.entries, ['settings']);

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

  const disposed = await cdp.evaluate(`(() => {
    globalThis.__codexPlusSkill.dispose();
    return {
      runtime: Boolean(globalThis.__codexPlusSkill),
      entries: document.querySelectorAll('[data-codex-plus-entry]').length,
      managedSettings: document.querySelectorAll(
        '[data-smart-shadow-entry="settings"]'
      ).length,
      snake: document.querySelectorAll(
        '[data-codex-plus-entry="snake"],#codex-plus-snake'
      ).length,
      style: Boolean(document.querySelector('style[data-codex-plus-skill]')),
    };
  })()`);
  assert.deepEqual(disposed, {
    runtime: false,
    entries: 0,
    managedSettings: 1,
    snake: 0,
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
    entries: ['settings'],
  });
});

test('current sidebar mounts settings and the secretary role badge in order', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = '';
    globalThis.__smartShadowCodexWindowRole = {
      schemaVersion: 1,
      roleId: 'secretary-office',
      windowBindingId: 'secretary-test-window',
    };
    globalThis.__smartShadowManagedWindow = {
      open() { globalThis.__settingsOpened = true; },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(CURRENT_FIXTURE)};
    return true;
  })()`);
  await waitFor(async () => await cdp.evaluate(
    `globalThis.__codexPlusSkill.status().phase === 'ready'`,
  ));
  await wait(120);
  const status = JSON.parse(await cdp.evaluate(
    'JSON.stringify(globalThis.__codexPlusSkill.status())',
  ));
  assert.equal(status.phase, 'ready');
  assert.deepEqual(status.entries, ['settings']);

  const state = await cdp.evaluate(`(() => {
      const settings = document.querySelector(
        '[data-codex-plus-entry="settings"]'
      );
      const badge = document.querySelector(
        '[data-codex-plus-window-role-badge="true"]'
      );
      const buttonHost = document.querySelector(
        '[data-sidebar-navigation-root="true"] button[aria-label="Usage"]'
      ).parentElement;
      const computed = getComputedStyle(badge);
      globalThis.__settingsOpened = false;
      settings.click();
      return {
        settingsCount: document.querySelectorAll(
          '[data-codex-plus-entry="settings"],[data-smart-shadow-entry="settings"]'
        ).length,
        settingsInFooter: settings.parentElement === buttonHost,
        badgeCount: document.querySelectorAll(
          '[data-codex-plus-window-role-badge="true"]'
        ).length,
        badgeText: badge.textContent,
        badgeRoleId: badge.dataset.codexPlusWindowRoleId,
        badgeInFooter: badge.parentElement === buttonHost,
        settingsFirst: buttonHost.firstElementChild === settings,
        badgeAfterSettings: settings.nextElementSibling === badge,
        badgeBeforeUsage: badge.nextElementSibling ===
          buttonHost.querySelector('button[aria-label="Usage"]'),
        badgePosition: computed.position,
        badgeRadius: computed.borderRadius,
        snakeCount: document.querySelectorAll(
          '[data-codex-plus-entry="snake"],#codex-plus-snake'
        ).length,
        opened: globalThis.__settingsOpened === true,
      };
    })()`);
  const usageButtons = await cdp.evaluate(
    `(() => {
      const row = document.querySelector(
        '[data-sidebar-navigation-root="true"] .h-toolbar'
      );
      return row ? row.querySelectorAll('button').length : -1;
    })()`,
  );
  assert.equal(usageButtons, 3);
  assert.equal(state.settingsCount, 1);
  assert.equal(state.settingsInFooter, true);
  assert.equal(state.badgeCount, 1);
  assert.equal(state.badgeText, '秘');
  assert.equal(state.badgeRoleId, 'secretary-office');
  assert.equal(state.badgeInFooter, true);
  assert.equal(state.settingsFirst, true);
  assert.equal(state.badgeAfterSettings, true);
  assert.equal(state.badgeBeforeUsage, true);
  assert.equal(state.badgePosition, 'static');
  assert.equal(state.badgeRadius, '999px');
  assert.equal(state.snakeCount, 0);
  assert.equal(state.opened, true);

  const disposed = await cdp.evaluate(`(() => {
    globalThis.__codexPlusSkill.dispose();
    return {
      runtime: Boolean(globalThis.__codexPlusSkill),
      entries: document.querySelectorAll('[data-codex-plus-entry]').length,
      managedSettings: document.querySelectorAll(
        '[data-smart-shadow-entry="settings"]'
      ).length,
      roleBadges: document.querySelectorAll(
        '[data-codex-plus-window-role-badge="true"]'
      ).length,
      style: Boolean(document.querySelector('style[data-codex-plus-skill]')),
    };
  })()`);
  assert.deepEqual(disposed, {
    runtime: false,
    entries: 0,
    managedSettings: 0,
    roleBadges: 0,
    style: false,
  });
});

test('current sidebar leaves entries unmounted when profile footer is ambiguous', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(CURRENT_FIXTURE)};
    const settings = document.createElement('div');
    settings.innerHTML = ${JSON.stringify(MANAGED_SETTINGS_BUTTON)};
    document.body.querySelector(
      '[data-sidebar-navigation-root="true"]'
    ).append(settings.firstElementChild);
    const footer = document.querySelector(
      '[data-sidebar-navigation-root="true"] .h-toolbar'
    );
    const secondUsage = document.createElement('button');
    secondUsage.type = 'button';
    secondUsage.setAttribute('aria-label', 'Usage');
    secondUsage.setAttribute('aria-haspopup', 'menu');
    secondUsage.innerHTML = '<span><svg width="20" height="20"></svg></span>';
    document.querySelector(
      '[data-sidebar-navigation-root="true"] button[aria-label="Usage"]'
    ).parentElement.append(secondUsage);
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  assert.deepEqual(
    await cdp.evaluate(`globalThis.__codexPlusSkill.status().entries`),
    [],
  );
  assert.equal(
    await cdp.evaluate(
      `document.querySelectorAll('[data-codex-plus-entry="settings"],` +
      `[data-smart-shadow-entry="settings"]').length`,
    ),
    1,
  );
});

test('current sidebar leaves entries unmounted without a unique usage control', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(CURRENT_FIXTURE_WITHOUT_USAGE)};
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  assert.deepEqual(
    await cdp.evaluate(`globalThis.__codexPlusSkill.status().entries`),
    [],
  );
  assert.equal(
    await cdp.evaluate(
      `document.querySelectorAll('[data-codex-plus-entry]').length`,
    ),
    0,
  );
});

test('project new task split cancels on real sidebar navigation, then re-arms cleanly', async t => {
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
    const host = document.createElement('div');
    host.dataset.fixtureMainThread = '';
    host.dataset.pipAnchorHost = 'codex-main-thread';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const marker = document.createElement('div');
    marker.dataset.aboveComposerConversationId =
      '00000000-0000-4000-8000-000000000220';
    host.append(marker);
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'main';
    area.append(host);
    document.body.append(area);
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
  assert.equal(afterNavigationClick.pending, false);
  assert.equal(afterNavigationClick.lastResult, 'navigation-changed');
  assert.equal(afterNavigationClick.last.attempts, 0);

  await cdp.evaluate(`(() => {
    globalThis.__threadReady = true;
    document.querySelector('#thread-composer')
      .setAttribute('aria-label', 'Work with Codex');
    return true;
  })()`);
  await wait(1_200);
  const afterNavigation = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    tabs: document.querySelectorAll(
      '[role="tab"][aria-label^="Side chat"]'
    ).length,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(afterNavigation.events, []);
  assert.equal(afterNavigation.tabs, 0);
  assert.equal(afterNavigation.split.pending, false);

  await cdp.evaluate(
    `document.querySelector('#start-project-chat').click()`,
  );
  await wait(300);
  await cdp.evaluate(`(() => {
    document.title = 'Second task';
    document.querySelector('#thread-composer')
      .setAttribute('aria-label', 'Do anything');
    const marker = document.querySelector(
      '[data-fixture-main-thread] [data-above-composer-conversation-id]'
    ) ?? document.querySelector(
      '[data-pip-anchor-host="codex-main-thread"] ' +
      '[data-above-composer-conversation-id]'
    );
    marker?.setAttribute(
      'data-above-composer-conversation-id',
      '00000000-0000-4000-8000-000000000221',
    );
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
  assert.deepEqual(withExistingChat.events, [{ready: true}]);
  assert.deepEqual(withExistingChat.tabs, ['Side chat 1']);
  assert.equal(withExistingChat.split.pending, false);
  assert.equal(withExistingChat.split.lastResult, 'opened');
  assert.equal(withExistingChat.split.last.attempts, 1);
});

test('project new task split never dispatches without a unique bound thread', async t => {
  const {cdp} = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)} + \`
      <button id="start-project-chat" type="button"
        aria-label="Start new chat in Test"><span>New task</span></button>
      <div id="thread-composer" contenteditable="true" role="textbox"
        aria-label="Do anything"
        style="display:block;width:600px;height:40px"></div>
    \`;
    globalThis.__autoSplitEvents = [];
    window.addEventListener('keydown', event => {
      if (!event.metaKey || String(event.key).toLowerCase() !== 't') return;
      globalThis.__autoSplitEvents.push({});
      event.preventDefault();
    }, true);
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await cdp.evaluate(
    `document.querySelector('#start-project-chat').click()`,
  );
  await wait(400);
  const armed = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(armed.events, []);
  assert.equal(armed.split.pending, true);

  await cdp.evaluate(`(() => {
    document.title = 'New task';
    const host = document.createElement('div');
    host.dataset.pipAnchorHost = 'codex-main-thread';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const marker = document.createElement('div');
    marker.dataset.aboveComposerConversationId =
      '00000000-0000-4000-8000-000000000240';
    host.append(marker);
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'main';
    area.append(host);
    document.body.append(area);
    return true;
  })()`);
  await wait(400);
  const bound = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(bound.events, []);
  assert.equal(bound.split.pending, true);

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-pip-anchor-host="codex-main-thread"] ' +
      '[data-above-composer-conversation-id]'
    ).remove();
    return true;
  })()`);
  await wait(1_400);
  const vanished = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(vanished.events, []);
  assert.equal(vanished.split.pending, false);
  assert.equal(vanished.split.lastResult, 'thread-changed');
});

test('project new task split refuses a thread that changed after arming', async t => {
  const {cdp} = await launchRuntime(t);
  const armedThreadId = '00000000-0000-4000-8000-000000000210';
  const switchedThreadId = '00000000-0000-4000-8000-000000000211';
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)} + \`
      <button id="start-project-chat" type="button"
        aria-label="Start new chat in Test"><span>New task</span></button>
      <div id="thread-composer" contenteditable="true" role="textbox"
        aria-label="Do anything"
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
  await wait(400);
  const armed = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(armed.events, []);
  assert.equal(armed.split.pending, true);

  await cdp.evaluate(`(() => {
    document.title = 'New task';
    const host = document.createElement('div');
    host.dataset.fixtureMainThread = '';
    host.dataset.pipAnchorHost = 'codex-main-thread';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const marker = document.createElement('div');
    marker.dataset.aboveComposerConversationId = ${JSON.stringify(armedThreadId)};
    host.append(marker);
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'main';
    area.append(host);
    document.body.append(area);
    return true;
  })()`);
  await wait(400);
  const captured = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(captured.events, []);
  assert.equal(captured.split.pending, true);

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-fixture-main-thread] [data-above-composer-conversation-id]'
    ).setAttribute(
      'data-above-composer-conversation-id',
      ${JSON.stringify(switchedThreadId)},
    );
    return true;
  })()`);
  await wait(1_400);
  const switched = JSON.parse(await cdp.evaluate(`JSON.stringify({
    events: globalThis.__autoSplitEvents,
    tabs: document.querySelectorAll(
      '[role="tab"][aria-label^="Side chat"]'
    ).length,
    split: globalThis.__codexPlusSkill.status().newTaskSplit,
  })`));
  assert.deepEqual(switched.events, []);
  assert.equal(switched.tabs, 0);
  assert.equal(switched.split.pending, false);
  assert.equal(switched.split.lastResult, 'thread-changed');
});

test('supervisor layout opens only the Issue browser tab and never synthesizes Command+T', async t => {
  const {cdp} = await launchRuntime(t);
  const threadId = '00000000-0000-4000-8000-000000000230';
  await installIssueNavigationFixture(cdp, {
    title: '主管｜Codex Plus',
    threadId,
    catalogCwd: '/work/codex-plus',
    windowRoleAdapter: true,
    binding: {
      thread_id: threadId,
      title: '主管｜Codex Plus',
      issue: 'https://github.com/felixlark/codex-plus/issues/67',
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#side-chat-tab')?.remove();
    globalThis.__autoSidePaneEvents = [];
    window.addEventListener('keydown', event => {
      if (!event.metaKey || String(event.key).toLowerCase() !== 't') return;
      globalThis.__autoSidePaneEvents.push(true);
      event.preventDefault();
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.id = 'auto-side-chat-tab';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-label', 'Side chat 1');
      tab.setAttribute('aria-controls', 'side-chat-panel-1');
      tab.style.cssText = 'display:block;width:160px;height:30px';
      document.body.append(tab);
    }, true);
    globalThis.__smartShadowCodexWindowRole = {
      schemaVersion: 1,
      roleId: 'supervisor-specialist',
      windowBindingId: 'supervisor-layout-test-window',
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const initialization = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status().windowRole?.initialization ?? null)',
    ));
    return initialization?.status === 'initialized';
  });
  await wait(600);

  const evidence = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    sidePaneEvents: globalThis.__autoSidePaneEvents,
    sideChatTabs: document.querySelectorAll(
      '[role="tab"][aria-label^="Side chat"]'
    ).length,
    initialization: globalThis.__codexPlusSkill.status()
      .windowRole?.initialization ?? null,
    layout: JSON.parse(
      globalThis.localStorage.getItem('codex-plus.window-role.v1') ?? '{}'
    ).roles?.['supervisor-specialist']?.layout ?? null,
  })`));
  assert.deepEqual(evidence.opens, [
    'https://github.com/felixlark/codex-plus/issues/67',
  ]);
  assert.deepEqual(evidence.sidePaneEvents, []);
  assert.equal(evidence.sideChatTabs, 0);
  assert.equal(evidence.initialization?.status, 'initialized');
  assert.equal(evidence.layout?.sidePane, 'issue-tab-only');
});

test('department managers keep one reusable Issue list tab', async t => {
  const {cdp} = await launchRuntime(t);
  await installIssueNavigationFixture(cdp, {
    title: '主管｜业务部',
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens,
    showTabsClicks: globalThis.__showTabsClicks,
    selected: document.querySelector(
      '#browser-tabs [role="tab"]'
    ).getAttribute('aria-selected'),
  })`));
  assert.equal(opened.status.role, 'manager');
  assert.equal(opened.status.kind, 'issues');
  assert.equal(opened.status.source, 'department');
  assert.equal(opened.status.subject, '业务部');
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
  assert.ok(opened.showTabsClicks > 0);
  assert.equal(opened.selected, 'true');

  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  assert.equal(
    JSON.parse(await cdp.evaluate('JSON.stringify(__issueNavigationOpens)'))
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
    globalThis.__issueNavigationTabClicks = 0;
    document.title = '主管｜业务部';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'switched';
  });
  const switched = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    clicks: globalThis.__issueNavigationTabClicks,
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

test('project managers resolve the repository from their project workspace', async t => {
  const {cdp} = await launchRuntime(t);
  const threadId = '00000000-0000-4000-8000-000000000067';
  await installIssueNavigationFixture(cdp, {
    title: '主管｜Codex Plus',
    threadId,
    catalogCwd: '/work/codex-plus',
    project: {
      projectId: 'project-codex-plus',
      label: 'codex-plus',
      path: '/work/codex-plus',
      rootPaths: ['/work/codex-plus'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'codex-plus'},
        root: '/work/codex-plus',
        repoPath: '',
      }],
    },
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens,
  })`));
  assert.equal(opened.status.role, 'manager');
  assert.equal(opened.status.source, 'project-cwd');
  assert.equal(opened.status.subject, 'Codex Plus');
  assert.equal(opened.status.repositoryPath, 'felixlark/codex-plus');
  assert.deepEqual(opened.opens.map(item => item.url), [
    'https://github.com/felixlark/codex-plus/issues',
  ]);
});

test('project managers keep cwd precedence in a multi-repository department project', async t => {
  const {cdp} = await launchRuntime(t);
  const threadId = '00000000-0000-4000-8000-000000000068';
  await installIssueNavigationFixture(cdp, {
    title: '主管｜Development',
    threadId,
    catalogCwd: '/work/cabinet',
    project: {
      projectId: 'project-development',
      label: 'Development',
      path: '/work/development',
      rootPaths: ['/work/development', '/work/cabinet'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [
        {
          ownerRepo: {
            owner: 'smart-shadow',
            repoName: 'Development',
          },
          root: '/work/development',
          repoPath: '',
        },
        {
          ownerRepo: {
            owner: 'smart-shadow',
            repoName: 'Cabinet',
          },
          root: '/work/cabinet',
          repoPath: '',
        },
      ],
    },
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
  })`));
  assert.equal(opened.status.role, 'manager');
  assert.equal(opened.status.source, 'project-cwd');
  assert.equal(opened.status.repositoryPath, 'smart-shadow/Cabinet');
  assert.deepEqual(opened.opens, [
    'https://github.com/smart-shadow/Cabinet/issues',
  ]);
});

test('project managers do not borrow an unrelated project repository', async t => {
  const {cdp} = await launchRuntime(t);
  const threadId = '00000000-0000-4000-8000-000000000069';
  await installIssueNavigationFixture(cdp, {
    title: '主管｜Codex Plus',
    threadId,
    catalogCwd: '/work/empty-project',
    project: {
      projectId: 'project-empty',
      label: 'empty-project',
      path: '/work/empty-project',
      rootPaths: ['/work/empty-project'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [],
    },
  });
  await cdp.evaluate(`(() => {
    const section = document.createElement('section');
    section.innerHTML = \`
      <div id="unrelated-project-container"
        data-sidebar-project-container-id="project:unrelated">
        <button id="unrelated-project-header" type="button"
          data-app-action-sidebar-project-label="unrelated"
          data-app-action-sidebar-project-row
          aria-label="unrelated">unrelated</button>
      </div>
    \`;
    document.querySelector('#project-fixture').append(section);
    const header = document.querySelector('#unrelated-project-header');
    header['__reactFiber$fixture'] = {
      memoizedProps: {
        group: {
          projectId: 'project-unrelated',
          gitRepos: [{
            ownerRepo: {owner: 'felixlark', repoName: 'codex-plus'},
            root: '/work/codex-plus',
            repoPath: '',
          }],
        },
      },
      return: null,
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult ===
      'project-repository-unavailable';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate('JSON.stringify(__issueNavigationOpens)')),
    [],
  );
});

test('Activity View managers resolve the repository from the current thread workspace', async t => {
  const {cdp} = await launchRuntime(t);
  const initialTitle = '主管｜wechat-use';
  const initialThreadId = '00000000-0000-4000-8000-000000000170';
  const activityTitle = '主管｜Codex Plus';
  const activityThreadId = '00000000-0000-4000-8000-000000000171';
  await installIssueNavigationFixture(cdp, {
    title: initialTitle,
    threadId: initialThreadId,
    catalogCwd: '/work/wechat-use',
    project: {
      projectId: 'project-wechat-use',
      label: 'wechat-use',
      path: '/work/wechat-use',
      rootPaths: ['/work/wechat-use'],
      threadKeys: [`local:${initialThreadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'wechat-use'},
        root: '/work/wechat-use',
        repoPath: '',
      }],
    },
    threadResponses: {
      [activityThreadId]: {
        thread: {
          id: activityThreadId,
          name: activityTitle,
          cwd: '/work/codex-plus',
          gitInfo: {
            originUrl: 'git@github.com:felixlark/codex-plus.git',
          },
        },
      },
    },
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');

  await switchToActivityTask(cdp, {
    title: activityTitle,
    threadId: activityThreadId,
  });
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'felixlark/codex-plus';
  });

  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens,
    calls: globalThis.__issueBindingCalls,
    browserTabsVisible:
      document.querySelector('#browser-tabs').style.display !== 'none',
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.equal(opened.status.role, 'manager');
  assert.equal(opened.status.source, 'thread-git');
  assert.equal(opened.status.repositoryPath, 'felixlark/codex-plus');
  assert.deepEqual(opened.opens.map(item => item.url), [
    'https://github.com/felixlark/codex-plus/issues',
  ]);
  assert.ok(opened.calls.some(call => call.method === 'thread/read'));
  assert.equal(opened.browserTabsVisible, true);
  assert.equal(
    opened.tabs.find(tab => tab.selected === 'true')?.label,
    'Issues · felixlark/codex-plus',
  );
});

test('a superseded Activity View workspace lookup cannot open an Issue tab', async t => {
  const {cdp} = await launchRuntime(t);
  const initialTitle = '主管｜wechat-use';
  const initialThreadId = '00000000-0000-4000-8000-000000000174';
  const activityTitle = '主管｜Codex Plus';
  const activityThreadId = '00000000-0000-4000-8000-000000000175';
  await installIssueNavigationFixture(cdp, {
    title: initialTitle,
    threadId: initialThreadId,
    catalogCwd: '/work/wechat-use',
    project: {
      projectId: 'project-wechat-use',
      label: 'wechat-use',
      path: '/work/wechat-use',
      rootPaths: ['/work/wechat-use'],
      threadKeys: [`local:${initialThreadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'wechat-use'},
        root: '/work/wechat-use',
        repoPath: '',
      }],
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await cdp.evaluate(`(() => {
    globalThis.__issueNavigationOpens = [];
    globalThis.__pendingThreadRead = null;
    const original = globalThis.electronBridge.sendMessageFromView;
    globalThis.electronBridge.sendMessageFromView = message => {
      if (message.request.method === 'thread/read') {
        globalThis.__pendingThreadRead = message.request;
        return Promise.resolve();
      }
      return original(message);
    };
    return true;
  })()`);

  await switchToActivityTask(cdp, {
    title: activityTitle,
    threadId: activityThreadId,
  });
  await waitFor(
    () => cdp.evaluate('Boolean(globalThis.__pendingThreadRead)'),
  );
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    const request = globalThis.__pendingThreadRead;
    window.dispatchEvent(new MessageEvent('message', {
      data: {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: request.id,
          result: {
            thread: {
              id: ${JSON.stringify(activityThreadId)},
              name: ${JSON.stringify(activityTitle)},
              cwd: '/work/codex-plus',
              gitInfo: {
                originUrl: 'git@github.com:felixlark/codex-plus.git',
              },
            },
          },
        },
      },
    }));
    return true;
  })()`);
  await wait(400);

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`)),
    {
      opens: [],
      status: {
        taskTitle: '普通任务',
        phase: 'unmatched',
        lastResult: 'ordinary-task',
      },
    },
  );
});

test('specialists open only their verified Issue detail and reuse that tab', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜侧栏默认打开主管和专员对应的 GitHub Issue';
  const threadId = '00000000-0000-4000-8000-000000000167';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/Users/test/Projects/codex-plus',
    project: {
      projectId: 'project-codex-plus',
      label: 'codex-plus',
      path: '/work/codex-plus',
      rootPaths: ['/work/codex-plus'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'codex-plus'},
        root: '/work/codex-plus',
        repoPath: '',
      }],
    },
    binding: {
      issue: 'https://github.com/felixlark/codex-plus/issues/67',
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    globalThis.__addBrowserTab(
      'https://github.com/example/other/issues/67',
      'Issue #67 · example/other'
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens,
    calls: globalThis.__issueBindingCalls,
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.equal(opened.status.role, 'specialist');
  assert.equal(opened.status.kind, 'issue');
  assert.equal(opened.status.source, 'title-binding');
  assert.equal(opened.status.repositoryPath, 'felixlark/codex-plus');
  assert.equal(opened.status.issueNumber, 67);
  assert.deepEqual(opened.opens.map(item => item.url), [
    'https://github.com/felixlark/codex-plus/issues/67',
  ]);
  assert.deepEqual(opened.calls, [{
    method: 'config/read',
    path: null,
  }, {
    method: 'fs/readFile',
    path:
      '/Users/test/Library/Application Support/codex-turn-close-hook/' +
      'title-bindings/00000000-0000-4000-8000-000000000167.json',
  }]);
  assert.equal(opened.tabs.length, 2);
  assert.equal(
    opened.tabs.find(tab => tab.selected === 'true')?.label,
    'Issue #67 · felixlark/codex-plus',
  );

  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    for (const tab of document.querySelectorAll('#browser-tabs [role="tab"]')) {
      tab.setAttribute('aria-selected', 'false');
    }
    document.querySelector('#side-chat-tab').setAttribute(
      'aria-selected',
      'true'
    );
    globalThis.__issueNavigationTabClicks = 0;
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'switched';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.length,
      clicks: globalThis.__issueNavigationTabClicks,
    })`)),
    {opens: 1, clicks: 1},
  );
});

test('new Issue tabs are claimed from navigation before the webview URL is readable', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜导航事件归属';
  const threadId = '00000000-0000-4000-8000-000000000193';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: 'https://github.com/example/alpha/pull/67',
    finalLabel: 'Pull #67 · example/alpha',
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
    navigation: globalThis.__delayedTabNavigation,
  })`));
  assert.deepEqual(opened.opens, [targetURL]);
  assert.equal(opened.navigation.eventURL, targetURL);
  assert.equal(opened.navigation.finalURL, null);
  assert.equal(opened.tabs.length, 1);
  assert.equal(opened.tabs[0].selected, 'true');
  assert.equal(opened.status.phase, 'opened');

  await wait(1_100);
  assert.equal(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__delayedTabNavigation.finalURL)',
    )),
    'https://github.com/example/alpha/pull/67',
  );
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          label: tab.getAttribute('aria-label'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [],
      tabs: [{
        label: 'Pull #67 · example/alpha',
        selected: 'true',
      }],
    },
  );
});

test('manager Issue lists use navigation events when the new tab URL is not ready', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '主管｜Codex Plus';
  const threadId = '00000000-0000-4000-8000-000000000194';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/beta',
    project: {
      projectId: 'project-beta',
      label: 'beta',
      path: '/work/beta',
      rootPaths: ['/work/beta'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'example', repoName: 'beta'},
        root: '/work/beta',
        repoPath: '',
      }],
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: 'https://github.com/example/beta/issues?q=is%3Aopen',
    finalLabel: 'example/beta: Issues',
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/beta';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
    navigation: globalThis.__delayedTabNavigation,
  })`));
  assert.equal(opened.status.source, 'project-cwd');
  assert.deepEqual(opened.opens, [
    'https://github.com/example/beta/issues',
  ]);
  assert.equal(
    opened.navigation.eventURL,
    'https://github.com/example/beta/issues',
  );
  assert.equal(opened.navigation.finalURL, null);
  assert.equal(opened.tabs.length, 1);
  assert.equal(opened.tabs[0].selected, 'true');

  await wait(1_100);
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => tab.getAttribute('aria-label')),
    })`)),
    {
      opens: [],
      tabs: ['example/beta: Issues'],
    },
  );
});

test('a later unrelated tab cannot revoke the target tab navigation', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜无关标签不抢归属';
  const threadId = '00000000-0000-4000-8000-000000000196';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: targetURL,
    finalLabel: 'Issue #67 · example/alpha',
    unrelatedAfterMs: 60,
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  await wait(1_100);
  const evidence = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.deepEqual(evidence.opens, [targetURL]);
  assert.equal(evidence.tabs.length, 2);
  assert.equal(
    evidence.tabs.find(tab =>
      tab.label === 'Issue #67 · example/alpha'
    )?.selected,
    'true',
  );
  assert.equal(
    evidence.tabs.find(tab => tab.label === 'Unrelated')?.selected,
    'false',
  );
});

test('an initially readable URL may redirect on the same load and still be reused', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜初始可读后重定向';
  const threadId = '00000000-0000-4000-8000-000000000197';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  const redirectedURL = 'https://github.com/example/alpha/pull/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: redirectedURL,
    finalLabel: 'Pull #67 · example/alpha',
    urlReadableAtNavigation: true,
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await wait(1_100);
  assert.equal(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__delayedTabNavigation.finalURL)',
    )),
    redirectedURL,
  );
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          label: tab.getAttribute('aria-label'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [],
      tabs: [{
        label: 'Pull #67 · example/alpha',
        selected: 'true',
      }],
    },
  );
});

test('manual navigation can replace a still-loading first navigation', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜首次加载中改页';
  const threadId = '00000000-0000-4000-8000-000000000199';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  const otherURL = 'https://github.com/example/alpha/issues/66';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: targetURL,
    finalLabel: 'Issue #67 · example/alpha',
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  assert.equal(
    await cdp.evaluate(
      'globalThis.__delayedTabNavigation.finalURL === null',
    ),
    true,
  );
  await cdp.evaluate(`(() => {
    globalThis.__delayedTabNavigation.navigate(
      ${JSON.stringify(otherURL)},
      'Issue #66 · example/alpha'
    );
    globalThis.__issueNavigationOpens = [];
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  await wait(1_100);
  const evidence = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.deepEqual(evidence.opens, [targetURL]);
  assert.equal(evidence.tabs.length, 2);
  assert.equal(
    evidence.tabs.find(tab =>
      tab.label === 'Issue #66 · example/alpha'
    )?.selected,
    'false',
  );
  assert.equal(
    evidence.tabs.find(tab =>
      tab.label === 'Issue #67 · example/alpha'
    )?.selected,
    'true',
  );
});

test('a tab navigated to another Issue is not reused as the original target', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜标签改页后重新归属';
  const threadId = '00000000-0000-4000-8000-000000000195';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  const otherURL = 'https://github.com/example/alpha/issues/66';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: targetURL,
    finalLabel: 'Issue #67 · example/alpha',
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await wait(1_100);
  await cdp.evaluate(`(() => {
    globalThis.__delayedTabNavigation.navigate(
      ${JSON.stringify(otherURL)},
      'Issue #66 · example/alpha'
    );
    globalThis.__issueNavigationOpens = [];
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  await wait(1_100);
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          label: tab.getAttribute('aria-label'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [targetURL],
      tabs: [
        {
          label: 'Issue #66 · example/alpha',
          selected: 'false',
        },
        {
          label: 'Issue #67 · example/alpha',
          selected: 'true',
        },
      ],
    },
  );
});

test('a tab completed before observation still invalidates after manual navigation', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜观察前已完成加载';
  const threadId = '00000000-0000-4000-8000-000000000198';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  const otherURL = 'https://github.com/example/alpha/issues/99';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await installCompletedBrowserTabBehavior(cdp, {
    loadedURL: targetURL,
    loadedLabel: 'Issue #67 · example/alpha',
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  await cdp.evaluate(`(() => {
    globalThis.__completedTabNavigation.navigate(
      ${JSON.stringify(otherURL)},
      'Issue #99 · example/alpha'
    );
    globalThis.__issueNavigationOpens = [];
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  const evidence = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.deepEqual(evidence.opens, [targetURL]);
  assert.equal(evidence.tabs.length, 2);
  assert.equal(
    evidence.tabs.find(tab =>
      tab.label === 'Issue #99 · example/alpha'
    )?.selected,
    'false',
  );
  assert.equal(
    evidence.tabs.find(tab =>
      tab.label === 'Issue #67 · example/alpha'
    )?.selected,
    'true',
  );
});

test('a visible right-panel thread does not hide the main task Issue', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜右侧会话不干扰';
  const mainThreadId = '00000000-0000-4000-8000-000000000184';
  const rightPanelThreadId = '00000000-0000-4000-8000-000000000185';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: mainThreadId,
    catalogCwd: '/work/codex-plus',
    bindings: {
      [mainThreadId]: {
        issue: 'https://github.com/felixlark/codex-plus/issues/67',
        title,
        thread_id: mainThreadId,
      },
      [rightPanelThreadId]: {
        issue: 'https://github.com/example/other/issues/67',
        title,
        thread_id: rightPanelThreadId,
      },
    },
  });
  await installRightPanelThread(cdp, {
    threadId: rightPanelThreadId,
    title,
  });
  await cdp.evaluate(`(() => {
    globalThis.__addBrowserTab(
      'https://example.test/right-panel',
      'Right panel'
    );
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'felixlark/codex-plus';
  });

  const evidence = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
    rightPanelThread: document.querySelector(
      '[data-fixture-right-panel-thread] ' +
      '[data-above-composer-conversation-id]'
    )?.getAttribute('data-above-composer-conversation-id'),
    rightPanelContent: document.querySelector(
      '[data-fixture-right-panel-content]'
    )?.textContent,
  })`));
  assert.deepEqual(evidence.opens, [
    'https://github.com/felixlark/codex-plus/issues/67',
  ]);
  assert.equal(evidence.rightPanelThread, rightPanelThreadId);
  assert.equal(evidence.rightPanelContent, '保留的右栏内容');
  assert.deepEqual(
    evidence.tabs.map(tab => tab.label),
    ['Right panel', 'Issue #67 · felixlark/codex-plus'],
  );
  assert.equal(
    evidence.tabs.find(tab => tab.selected === 'true')?.label,
    'Issue #67 · felixlark/codex-plus',
  );
});

test('a right-panel binding cannot stand in for the main body', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜右栏不能冒用身份';
  const mainThreadId = '00000000-0000-4000-8000-000000000186';
  const rightPanelThreadId = '00000000-0000-4000-8000-000000000187';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: mainThreadId,
    catalogCwd: '/work/codex-plus',
    bindings: {
      [rightPanelThreadId]: {
        issue: 'https://github.com/example/other/issues/67',
        title,
        thread_id: rightPanelThreadId,
      },
    },
  });
  await installRightPanelThread(cdp, {
    threadId: rightPanelThreadId,
    title,
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'issue-binding-absent';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      reads: globalThis.__issueBindingCalls.filter(
        call => call.method === 'fs/readFile'
      ),
    })`)),
    {
      opens: [],
      reads: [{
        method: 'fs/readFile',
        path:
          '/Users/test/Library/Application Support/codex-turn-close-hook/' +
          'title-bindings/00000000-0000-4000-8000-000000000186.json',
      }],
    },
  );
});

test('Activity View specialists recover the current task after the sidebar bootstrap is stale', async t => {
  const {cdp} = await launchRuntime(t);
  const managerTitle = '主管｜Codex Plus';
  const managerThreadId = '00000000-0000-4000-8000-000000000172';
  const specialistTitle = '专员 #67｜修复 Activity View 的 GitHub 分屏';
  const specialistThreadId = '00000000-0000-4000-8000-000000000173';
  await installIssueNavigationFixture(cdp, {
    title: managerTitle,
    threadId: managerThreadId,
    catalogCwd: '/work/codex-plus',
    project: {
      projectId: 'project-codex-plus',
      label: 'codex-plus',
      path: '/work/codex-plus',
      rootPaths: ['/work/codex-plus'],
      threadKeys: [`local:${managerThreadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'codex-plus'},
        root: '/work/codex-plus',
        repoPath: '',
      }],
    },
    binding: {
      issue: 'https://github.com/felixlark/codex-plus/issues/67',
      title: specialistTitle,
      thread_id: specialistThreadId,
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');

  await switchToActivityTask(cdp, {
    title: specialistTitle,
    threadId: specialistThreadId,
  });
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens.map(item => item.url))',
    )),
    ['https://github.com/felixlark/codex-plus/issues/67'],
  );

  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(specialistTitle)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });

  const reused = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .filter(tab =>
        tab.getAttribute('aria-label') ===
          'Issue #67 · felixlark/codex-plus'
      )
      .map(tab => tab.getAttribute('aria-selected')),
  })`));
  assert.equal(reused.opens, 1);
  assert.deepEqual(reused.tabs, ['true']);
});

test('Activity View uses the visible main-thread identity for same-title switches', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜同名不同线程';
  const firstThreadId = '00000000-0000-4000-8000-000000000178';
  const secondThreadId = '00000000-0000-4000-8000-000000000179';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: firstThreadId,
    catalogCwd: '/work/alpha',
    project: {
      projectId: 'project-alpha',
      label: 'alpha',
      path: '/work/alpha',
      rootPaths: ['/work/alpha'],
      threadKeys: [`local:${firstThreadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'example', repoName: 'alpha'},
        root: '/work/alpha',
        repoPath: '',
      }],
    },
    bindings: {
      [firstThreadId]: {
        issue: 'https://github.com/example/alpha/issues/67',
        title,
        thread_id: firstThreadId,
      },
      [secondThreadId]: {
        issue: 'https://github.com/example/beta/issues/67',
        title,
        thread_id: secondThreadId,
      },
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/alpha';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');

  await switchToActivityTask(cdp, {
    title,
    threadId: secondThreadId,
    preserveRows: true,
    dispatchRoute: false,
    replaceMainThreadAfterClick: true,
  });
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/beta';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`)),
    {
      opens: ['https://github.com/example/beta/issues/67'],
      status: {
        role: 'specialist',
        kind: 'issue',
        source: 'title-binding',
        subject: '#67',
        repositoryPath: 'example/beta',
        issueNumber: 67,
        targetURL: 'https://github.com/example/beta/issues/67',
        url: 'https://github.com/example/beta/issues/67',
        tabLabel: 'Issue #67 · example/beta',
        taskTitle: title,
        threadId: '00000000-0000-4000-8000-000000000179',
        phase: 'opened',
        lastResult: 'opened',
        tabMatchCount: 1,
        tabMatchIDs: ['browser-tab-2'],
        tabMatchURLs: ['https://github.com/example/beta/issues/67'],
        tabMatchSources: [['opened']],
      },
    },
  );
});

test('Activity View same-title switches preserve the right-panel tab and content', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜同名切换保留右栏';
  const firstThreadId = '00000000-0000-4000-8000-000000000188';
  const secondThreadId = '00000000-0000-4000-8000-000000000189';
  const rightPanelThreadId = '00000000-0000-4000-8000-000000000190';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: firstThreadId,
    catalogCwd: '/work/alpha',
    bindings: {
      [firstThreadId]: {
        issue: 'https://github.com/example/alpha/issues/67',
        title,
        thread_id: firstThreadId,
      },
      [secondThreadId]: {
        issue: 'https://github.com/example/beta/issues/67',
        title,
        thread_id: secondThreadId,
      },
      [rightPanelThreadId]: {
        issue: 'https://github.com/example/other/issues/67',
        title,
        thread_id: rightPanelThreadId,
      },
    },
  });
  await installRightPanelThread(cdp, {
    threadId: rightPanelThreadId,
    title,
  });
  await cdp.evaluate(`(() => {
    globalThis.__addBrowserTab('https://example.test/keep-open', 'Keep this tab');
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/alpha';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');

  await switchToActivityTask(cdp, {
    title,
    threadId: secondThreadId,
    preserveRows: true,
    dispatchRoute: false,
    replaceMainThreadAfterClick: true,
  });
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/beta';
  });

  const evidence = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => tab.getAttribute('aria-label')),
    rightPanelThread: document.querySelector(
      '[data-fixture-right-panel-thread] ' +
      '[data-above-composer-conversation-id]'
    )?.getAttribute('data-above-composer-conversation-id'),
    rightPanelContent: document.querySelector(
      '[data-fixture-right-panel-content]'
    )?.textContent,
    sideChatPresent: Boolean(document.querySelector('#side-chat-tab')),
  })`));
  assert.deepEqual(evidence.opens, [
    'https://github.com/example/beta/issues/67',
  ]);
  assert.ok(evidence.tabs.includes('Keep this tab'));
  assert.ok(evidence.tabs.includes('Issue #67 · example/beta'));
  assert.equal(evidence.rightPanelThread, rightPanelThreadId);
  assert.equal(evidence.rightPanelContent, '保留的右栏内容');
  assert.equal(evidence.sideChatPresent, true);
});

test('same-title manager switches cannot reuse another project row', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '主管｜Codex Plus';
  const firstThreadId = '00000000-0000-4000-8000-000000000182';
  const secondThreadId = '00000000-0000-4000-8000-000000000183';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: firstThreadId,
    catalogCwd: '/work/alpha',
    project: {
      projectId: 'project-alpha',
      label: 'alpha',
      path: '/work/alpha',
      rootPaths: ['/work/alpha'],
      threadKeys: [`local:${firstThreadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'example', repoName: 'alpha'},
        root: '/work/alpha',
        repoPath: '',
      }],
    },
    threadResponses: {
      [secondThreadId]: {
        thread: {
          id: secondThreadId,
          name: title,
          cwd: '/work/beta',
          gitInfo: {
            originUrl: 'git@github.com:example/beta.git',
          },
        },
      },
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/alpha';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');

  await switchToActivityTask(cdp, {
    title,
    threadId: secondThreadId,
    preserveRows: true,
    dispatchRoute: false,
    replaceMainThreadAfterClick: true,
  });
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/beta';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      repositoryPath:
        globalThis.__codexPlusSkill.status().issueNavigation.repositoryPath,
      source: globalThis.__codexPlusSkill.status().issueNavigation.source,
    })`)),
    {
      opens: ['https://github.com/example/beta/issues'],
      repositoryPath: 'example/beta',
      source: 'thread-git',
    },
  );
});

test('ambiguous visible main threads stay fail-closed', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜身份歧义';
  const threadId = '00000000-0000-4000-8000-000000000180';
  const otherThreadId = '00000000-0000-4000-8000-000000000181';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/codex-plus',
    binding: {
      issue: 'https://github.com/felixlark/codex-plus/issues/67',
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await cdp.evaluate(`(() => {
    globalThis.__issueNavigationOpens = [];
    const host = document.createElement('div');
    host.dataset.fixtureMainThread = 'second';
    host.dataset.pipAnchorHost = 'codex-main-thread';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    const marker = document.createElement('div');
    marker.dataset.aboveComposerConversationId =
      ${JSON.stringify(otherThreadId)};
    host.append(marker);
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'main';
    area.append(host);
    document.querySelector('#root').append(area);
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'thread-binding-ambiguous';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('visible threads without a trusted main area stay fail-closed', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜没有可信主区';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: null,
    mainThreadId: null,
  });
  await cdp.evaluate(`(() => {
    for (const id of [
      '00000000-0000-4000-8000-000000000191',
      '00000000-0000-4000-8000-000000000192',
    ]) {
      const host = document.createElement('div');
      host.dataset.pipAnchorHost = 'codex-main-thread';
      host.style.cssText =
        'position:fixed;inset:0;pointer-events:none;display:block;';
      const marker = document.createElement('div');
      marker.dataset.aboveComposerConversationId = id;
      host.append(marker);
      document.body.append(host);
    }
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'thread-binding-ambiguous';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('Activity View refreshes the sidebar catalog when task rows are unavailable', async t => {
  const {cdp} = await launchRuntime(t);
  const managerTitle = '主管｜Codex Plus';
  const managerThreadId = '00000000-0000-4000-8000-000000000176';
  const specialistTitle = '专员 #67｜修复 Activity View 的 GitHub 分屏';
  const specialistThreadId = '00000000-0000-4000-8000-000000000177';
  await installIssueNavigationFixture(cdp, {
    title: managerTitle,
    threadId: managerThreadId,
    mainThreadId: null,
    catalogCwd: '/work/codex-plus',
    project: {
      projectId: 'project-codex-plus',
      label: 'codex-plus',
      path: '/work/codex-plus',
      rootPaths: ['/work/codex-plus'],
      threadKeys: [`local:${managerThreadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'codex-plus'},
        root: '/work/codex-plus',
        repoPath: '',
      }],
    },
    binding: {
      issue: 'https://github.com/felixlark/codex-plus/issues/67',
      title: specialistTitle,
      thread_id: specialistThreadId,
    },
  });
  await cdp.evaluate(`(() => {
    globalThis.__bootstrapReads = 0;
    const original = globalThis.electronBridge.getInitialSidebarBootstrap;
    globalThis.electronBridge.getInitialSidebarBootstrap = async () => {
      globalThis.__bootstrapReads++;
      const result = await original();
      if (globalThis.__bootstrapReads === 1) return result;
      return {
        ...result,
        catalogEntries: [
          ...(result.catalogEntries ?? []),
          {
            threadId: ${JSON.stringify(specialistThreadId)},
            displayTitle: ${JSON.stringify(specialistTitle)},
            cwd: '/work/codex-plus',
          },
        ],
      };
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await cdp.evaluate(`(() => {
    globalThis.__issueNavigationOpens = [];
    document.querySelector('#project-fixture').replaceChildren();
    document.title = ${JSON.stringify(specialistTitle)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      reads: globalThis.__bootstrapReads,
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
    })`)),
    {
      reads: 2,
      opens: ['https://github.com/felixlark/codex-plus/issues/67'],
    },
  );
});

test('a Department project specialist can use its exact owning project repository', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #125｜博智科技专利布局、现有申请止损与项目专利管线';
  const threadId = '00000000-0000-4000-8000-000000000125';
  const targetURL =
    'https://github.com/smart-shadow/Publication/issues/125';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/Users/test/Documents/Publication',
  });
  await installFloatingProjectSpecialistRow(cdp, {
    title,
    rowThreadKey: `local:${threadId}`,
    project: {
      projectId: 'project-publication',
      label: 'Publication',
      path: '/Users/test/Documents/Publication',
      rootPaths: ['/Users/test/Documents/Publication'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [{
        ownerRepo: {
          owner: 'smart-shadow',
          repoName: 'Publication',
        },
        root: '/Users/test/Documents/Publication',
        repoPath: '',
      }],
    },
  });

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    selected: document.querySelector(
      '#browser-tabs [role="tab"]'
    ).getAttribute('aria-selected'),
  })`));
  assert.equal(opened.status.role, 'specialist');
  assert.equal(opened.status.source, 'project-specialist-fallback');
  assert.equal(opened.status.repositoryPath, 'smart-shadow/Publication');
  assert.equal(opened.status.issueNumber, 125);
  assert.equal(opened.status.targetURL, targetURL);
  assert.deepEqual(opened.opens, [targetURL]);
  assert.equal(opened.selected, 'true');
});

test('a multi-repository Department project uses its canonical repository', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #29｜核查 Clash 绕过自动选路的例外';
  const threadId = '00000000-0000-4000-8000-000000000029';
  const targetURL =
    'https://github.com/smart-shadow/Development/issues/29';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '',
  });
  await installFloatingProjectSpecialistRow(cdp, {
    title,
    rowThreadKey: `local:${threadId}`,
    project: {
      projectId: 'project-development',
      label: 'Development',
      path: '/Users/test/Documents/Development',
      rootPaths: [
        '/Users/test/Documents/Development',
        '/Users/test/Documents/Cabinet',
      ],
      threadKeys: [`local:${threadId}`],
      gitRepos: [
        {
          ownerRepo: {
            owner: 'smart-shadow',
            repoName: 'Development',
          },
          root: '/Users/test/Documents/Development',
          repoPath: '',
        },
        {
          ownerRepo: {
            owner: 'smart-shadow',
            repoName: 'Cabinet',
          },
          root: '/Users/test/Documents/Cabinet',
          repoPath: '',
        },
      ],
    },
  });

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
  })`));
  assert.equal(opened.status.source, 'project-specialist-fallback');
  assert.equal(opened.status.repositoryPath, 'smart-shadow/Development');
  assert.equal(opened.status.targetURL, targetURL);
  assert.deepEqual(opened.opens, [targetURL]);
});

test('a ChatGPT-linked Department project supplies its exact repository', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #739｜Issue 正文说人话排查与 EGM 复核';
  const threadId = '00000000-0000-4000-8000-000000000739';
  const linkedProjectId = '91a821ba-6784-4d3b-9259-7077b99fe4d1';
  const providerProjectId = 'g-p-a56519f3daf48191b0674dc5743a4ef0';
  const targetURL =
    'https://github.com/smart-shadow/Cabinet/issues/739';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '',
  });
  await installFloatingLinkedDepartmentSpecialistRow(cdp, {
    title,
    rowThreadKey: `local:${threadId}`,
    localProjectId: linkedProjectId,
    localProjectName: 'Cabinet',
    providerProjectId,
    rootPaths: ['/Users/test/Documents/Cabinet'],
    orderedThreadIds: [threadId],
  });

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const opened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
  })`));
  assert.equal(opened.status.source, 'project-specialist-fallback');
  assert.equal(opened.status.repositoryPath, 'smart-shadow/Cabinet');
  assert.equal(opened.status.targetURL, targetURL);
  assert.deepEqual(opened.opens, [targetURL]);
});

test('a ChatGPT-linked project cannot borrow a thread outside its order', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #740｜不能借用 Cabinet 项目';
  const threadId = '00000000-0000-4000-8000-000000000740';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '',
  });
  await installFloatingLinkedDepartmentSpecialistRow(cdp, {
    title,
    rowThreadKey: `local:${threadId}`,
    localProjectId: '91a821ba-6784-4d3b-9259-7077b99fe4d1',
    localProjectName: 'Cabinet',
    providerProjectId: 'g-p-a56519f3daf48191b0674dc5743a4ef0',
    rootPaths: ['/Users/test/Documents/Cabinet'],
    orderedThreadIds: ['00000000-0000-4000-8000-000000000999'],
  });

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'issue-binding-absent';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('a failed binding read cannot enable the project fallback', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #127｜绑定读取失败不能猜 Issue';
  const threadId = '00000000-0000-4000-8000-000000000127';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/Users/test/Documents/Publication',
  });
  await installFloatingProjectSpecialistRow(cdp, {
    title,
    rowThreadKey: `local:${threadId}`,
    project: {
      projectId: 'project-publication',
      label: 'Publication',
      path: '/Users/test/Documents/Publication',
      rootPaths: ['/Users/test/Documents/Publication'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [{
        ownerRepo: {
          owner: 'smart-shadow',
          repoName: 'Publication',
        },
        root: '/Users/test/Documents/Publication',
        repoPath: '',
      }],
    },
  });
  await cdp.evaluate(`(() => {
    const original = globalThis.electronBridge.sendMessageFromView;
    globalThis.electronBridge.sendMessageFromView = message => {
      const request = message.request;
      if (request.method !== 'fs/readFile') return original(message);
      queueMicrotask(() => window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mcp-response',
          hostId: 'local',
          message: {
            id: request.id,
            error: {code: -32601, message: 'Method not found'},
          },
        },
      })));
      return Promise.resolve();
    };
    return true;
  })()`);

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult ===
      'issue-binding-read-failed';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('ordinary and unbound specialist navigation without a project stay fail-closed', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #68｜没有可靠绑定的任务';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: '00000000-0000-4000-8000-000000000168',
    catalogCwd: '/Users/test/Projects/codex-plus',
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'issue-binding-absent';
  });
  assert.equal(
    JSON.parse(await cdp.evaluate('JSON.stringify(__issueNavigationOpens)'))
      .length,
    0,
  );

  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });

  await cdp.evaluate(`(() => {
    globalThis.__pendingBindingRequest = null;
    const original = globalThis.electronBridge.sendMessageFromView;
    globalThis.electronBridge.sendMessageFromView = message => {
      if (message.request.method === 'fs/readFile') {
        globalThis.__pendingBindingRequest = message.request;
        return Promise.resolve();
      }
      return original(message);
    };
    globalThis.__pendingTitle = '专员 #67｜旧任务';
    globalThis.__pendingThreadID = '00000000-0000-4000-8000-000000000067';
    const row = document.createElement('div');
    row.setAttribute('data-sidebar-cycle-item', '');
    row.setAttribute('data-app-action-sidebar-thread-row', '');
    row.setAttribute('data-app-action-sidebar-thread-selected', 'true');
    row.setAttribute(
      'data-app-action-sidebar-thread-id',
      'local:' + globalThis.__pendingThreadID
    );
    row.setAttribute(
      'data-app-action-sidebar-thread-title',
      globalThis.__pendingTitle
    );
    row.setAttribute('aria-label', globalThis.__pendingTitle);
    document.body.append(row);
    document.title = globalThis.__pendingTitle;
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'resolving';
  });
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    const binding = {
      issue: 'https://github.com/felixlark/codex-plus/issues/67',
      title: globalThis.__pendingTitle,
      thread_id: globalThis.__pendingThreadID,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(binding));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    window.dispatchEvent(new MessageEvent('message', {
      data: {
        type: 'mcp-response',
        hostId: 'local',
        message: {
          id: globalThis.__pendingBindingRequest.id,
          result: {dataBase64: btoa(binary)},
        },
      },
    }));
    return true;
  })()`);
  await wait(400);
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`)),
    {
      opens: [],
      status: {
        taskTitle: '普通任务',
        phase: 'unmatched',
        lastResult: 'ordinary-task',
      },
    },
  );
});

test('a row without a thread ID cannot borrow a project fallback', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #126｜不能借用无关项目';
  const threadId = '00000000-0000-4000-8000-000000000126';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    mainThreadId: '',
    catalogCwd: '/Users/test/Documents/Unrelated',
  });
  await installFloatingProjectSpecialistRow(cdp, {
    title,
    rowThreadKey: null,
    project: {
      projectId: 'project-publication',
      label: 'Publication',
      path: '/Users/test/Documents/Publication',
      rootPaths: ['/Users/test/Documents/Publication'],
      threadKeys: [
        'local:00000000-0000-4000-8000-000000000999',
      ],
      gitRepos: [{
        ownerRepo: {
          owner: 'smart-shadow',
          repoName: 'Publication',
        },
        root: '/Users/test/Documents/Publication',
        repoPath: '',
      }],
    },
  });

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'issue-binding-absent';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('a project group that omits the specialist thread cannot supply a fallback', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #128｜不能借用无关项目';
  const threadId = '00000000-0000-4000-8000-000000000128';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/Users/test/Documents/Unrelated',
  });
  await installFloatingProjectSpecialistRow(cdp, {
    title,
    rowThreadKey: `local:${threadId}`,
    project: {
      projectId: 'project-publication',
      label: 'Publication',
      path: '/Users/test/Documents/Publication',
      rootPaths: ['/Users/test/Documents/Publication'],
      threadKeys: [
        'local:00000000-0000-4000-8000-000000000999',
      ],
      gitRepos: [{
        ownerRepo: {
          owner: 'smart-shadow',
          repoName: 'Publication',
        },
        root: '/Users/test/Documents/Publication',
        repoPath: '',
      }],
    },
  });

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'issue-binding-absent';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('specialist title numbers cannot override the bound Issue number', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #68｜标题编号与绑定不一致';
  const threadId = '00000000-0000-4000-8000-000000000068';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/Users/test/Projects/codex-plus',
    project: {
      projectId: 'project-codex-plus',
      label: 'codex-plus',
      path: '/work/codex-plus',
      rootPaths: ['/work/codex-plus'],
      threadKeys: [`local:${threadId}`],
      gitRepos: [{
        ownerRepo: {owner: 'felixlark', repoName: 'codex-plus'},
        root: '/work/codex-plus',
        repoPath: '',
      }],
    },
    binding: {
      issue: 'https://github.com/felixlark/codex-plus/issues/69',
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(RUNTIME);

  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult ===
      'issue-binding-number-mismatch';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      calls: globalThis.__issueBindingCalls,
    })`)),
    {
      opens: [],
      calls: [{
        method: 'config/read',
        path: null,
      }, {
        method: 'fs/readFile',
        path:
          '/Users/test/Library/Application Support/codex-turn-close-hook/' +
          'title-bindings/00000000-0000-4000-8000-000000000068.json',
      }],
    },
  );
});

test('a superseded manager task cannot open after delayed tab chrome appears', async t => {
  const {cdp} = await launchRuntime(t);
  await installIssueNavigationFixture(cdp, {
    title: '主管｜业务部',
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#side-chat-tab').remove();
    document.querySelector('#show-tabs').remove();
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'pending';
  });

  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-label', 'Unrelated');
    document.body.append(tab);
    return true;
  })()`);
  await wait(500);
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`)),
    {
      opens: [],
      status: {
        taskTitle: '普通任务',
        phase: 'unmatched',
        lastResult: 'ordinary-task',
      },
    },
  );
});

test('collapsed right panel waits for visible browser tabs before reusing a target', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜收起的右栏就绪';
  const threadId = '00000000-0000-4000-8000-000000000193';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    const previous = document.querySelector('#show-tabs');
    const show = previous.cloneNode(true);
    previous.replaceWith(show);
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.style.display = 'none';
      setTimeout(() => {
        document.querySelector('#right-panel-fixture').style.display = 'block';
        document.querySelector('#browser-tabs').style.display = 'block';
      }, 700);
    });
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);

  await waitFor(() => cdp.evaluate(
    'globalThis.__showTabsClicks > 0'
  ));
  const beforeVisible = JSON.parse(await cdp.evaluate(`JSON.stringify({
    browserTabsVisible:
      document.querySelector('#browser-tabs').style.display !== 'none',
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens,
  })`));
  assert.equal(beforeVisible.browserTabsVisible, false);
  assert.notEqual(beforeVisible.status.lastResult, 'selected');
  assert.deepEqual(beforeVisible.opens, []);

  await waitFor(async () => {
    const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
      browserTabsVisible:
        document.querySelector('#browser-tabs').style.display !== 'none',
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`));
    return state.browserTabsVisible &&
      state.status?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => tab.getAttribute('aria-selected')),
    })`)),
    {
      opens: [],
      tabs: ['true'],
    },
  );
});

test('collapsed right panel rejects aria-hidden, inert, opacity and offscreen tabs', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜真实收起态';
  const threadId = '00000000-0000-4000-8000-000000000195';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    const show = document.querySelector('#show-tabs');
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.style.display = 'none';
    });
    const panel = document.querySelector('#right-panel-fixture');
    panel.style.cssText =
      'display:flex;position:fixed;right:0;top:0;width:320px;' +
      'height:45px;overflow:hidden';
    panel.setAttribute('aria-hidden', 'true');
    const tabs = document.querySelector('#browser-tabs');
    tabs.style.cssText = 'display:flex;width:320px;height:45px';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(() => cdp.evaluate('globalThis.__showTabsClicks > 0'));

  const assertWaiting = async label => {
    await wait(200);
    const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
      status: globalThis.__codexPlusSkill.status().issueNavigation,
      opens: globalThis.__issueNavigationOpens,
      selected: [...document.querySelectorAll(
        '#browser-tabs [role="tab"]'
      )].some(tab => tab.getAttribute('aria-selected') === 'true'),
    })`));
    assert.notEqual(state.status?.lastResult, 'selected', label);
    assert.deepEqual(state.opens, [], label);
  };

  await assertWaiting('aria-hidden right panel');

  await cdp.evaluate(`(() => {
    const panel = document.querySelector('#right-panel-fixture');
    panel.removeAttribute('aria-hidden');
    panel.setAttribute('inert', '');
    return true;
  })()`);
  await assertWaiting('inert right panel');

  await cdp.evaluate(`(() => {
    const panel = document.querySelector('#right-panel-fixture');
    panel.removeAttribute('inert');
    panel.style.opacity = '0';
    return true;
  })()`);
  await assertWaiting('transparent right panel');

  await cdp.evaluate(`(() => {
    const panel = document.querySelector('#right-panel-fixture');
    panel.style.opacity = '1';
    panel.style.transform = 'translateX(100%)';
    return true;
  })()`);
  await assertWaiting('offscreen right panel');

  await cdp.evaluate(`(() => {
    const panel = document.querySelector('#right-panel-fixture');
    panel.style.opacity = '1';
    panel.style.transform = 'none';
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status().issueNavigation)',
    ));
    return status?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => tab.getAttribute('aria-selected')),
    })`)),
    {
      opens: [],
      tabs: ['true'],
    },
  );
});

test('visible right strip ignores a hidden target tab', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜隐藏目标标签';
  const threadId = '00000000-0000-4000-8000-000000000198';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#fixture-new-tab')?.remove();
    document.querySelector('#right-panel-fixture').style.display = 'flex';
    const tabs = document.querySelector('#browser-tabs');
    tabs.style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    const tab = document.querySelector('#browser-tabs [role="tab"]');
    globalThis.__activateBrowserTab(tab);
    tab.setAttribute('aria-hidden', 'true');
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(() => cdp.evaluate('globalThis.__showTabsClicks > 0'));

  const assertWaiting = async label => {
    await wait(200);
    const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
      status: globalThis.__codexPlusSkill.status().issueNavigation,
      opens: globalThis.__issueNavigationOpens,
    })`));
    assert.notEqual(state.status?.lastResult, 'selected', label);
    assert.deepEqual(state.opens, [], label);
  };

  await assertWaiting('aria-hidden target tab');

  await cdp.evaluate(`(() => {
    const tab = document.querySelector('#browser-tabs [role="tab"]');
    tab.removeAttribute('aria-hidden');
    tab.setAttribute('inert', '');
    return true;
  })()`);
  await assertWaiting('inert target tab');

  await cdp.evaluate(`(() => {
    const tab = document.querySelector('#browser-tabs [role="tab"]');
    tab.removeAttribute('inert');
    tab.style.opacity = '0';
    return true;
  })()`);
  await assertWaiting('transparent target tab');

  await cdp.evaluate(`
    document.querySelector('#browser-tabs [role="tab"]').style.opacity = '1'
  `);
  await waitFor(async () => {
    const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
      status: globalThis.__codexPlusSkill.status().issueNavigation,
      opens: globalThis.__issueNavigationOpens,
      selected: document.querySelector(
        '#browser-tabs [role="tab"]'
      ).getAttribute('aria-selected'),
    })`));
    return state.status?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      selected: document.querySelector(
        '#browser-tabs [role="tab"]'
      ).getAttribute('aria-selected'),
    })`)),
    {
      opens: [],
      selected: 'true',
    },
  );
});

test('Activity View reopens the current task right panel after collapse', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜Activity 当前任务重开';
  const threadId = '00000000-0000-4000-8000-000000000194';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: 'https://github.com/example/alpha/issues/67',
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const initial = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
  })`));

  await cdp.evaluate(`(() => {
    document.querySelector('#browser-tabs').style.display = 'none';
    const show = document.createElement('button');
    show.type = 'button';
    show.id = 'collapsed-show-tabs';
    show.setAttribute('aria-label', 'Show tabs');
    show.textContent = 'Show tabs';
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.remove();
      document.querySelector('#browser-tabs').style.display = 'block';
    });
    document.body.append(show);

    const activity = document.createElement('button');
    activity.type = 'button';
    activity.setAttribute('aria-label', 'Activity view');
    activity.setAttribute('aria-pressed', 'true');
    activity.textContent = 'Activity view';
    document.body.append(activity);

    const summary = document.createElement('button');
    summary.type = 'button';
    summary.dataset.slot = 'thread-summary-panel-item-button';
    summary.style.cssText = 'position:fixed;left:10px;top:10px';
    const label = document.createElement('span');
    label.dataset.slot = 'thread-summary-panel-item-label';
    label.textContent = ${JSON.stringify(title)};
    summary.append(label);
    summary['__reactFiber$fixture'] = {
      memoizedProps: {
        task: {
          id: ${JSON.stringify(threadId)},
          kind: 'codex',
          target: 'local',
        },
      },
      return: null,
    };
    document.body.append(summary);
    return true;
  })()`);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-slot="thread-summary-panel-item-button"]'
    ).click();
    return true;
  })()`);

  await waitFor(async () => {
    const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
      browserTabsVisible:
        document.querySelector('#browser-tabs').style.display !== 'none',
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`));
    return state.browserTabsVisible &&
      state.status?.lastResult === 'selected';
  });
  const reopened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.equal(reopened.opens, initial.opens);
  assert.equal(reopened.showTabsClicks, initial.showTabsClicks + 1);
  assert.deepEqual(reopened.tabs, [{
    label: 'Issue #67 · example/alpha',
    selected: 'true',
  }]);
});

test('Activity View does not reopen an old same-title task before switching', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜同名 Activity 切换';
  const firstThreadId = '00000000-0000-4000-8000-000000000199';
  const secondThreadId = '00000000-0000-4000-8000-000000000200';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: firstThreadId,
    catalogCwd: '/work/alpha',
    bindings: {
      [firstThreadId]: {
        issue: 'https://github.com/example/alpha/issues/67',
        title,
        thread_id: firstThreadId,
      },
      [secondThreadId]: {
        issue: 'https://github.com/example/beta/issues/67',
        title,
        thread_id: secondThreadId,
      },
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.repositoryPath === 'example/alpha';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');
  const before = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
  })`));

  await cdp.evaluate(`(() => {
    for (const tab of document.querySelectorAll(
      '#browser-tabs [role="tab"]'
    )) {
      tab.closest('[data-tab-id]')?.remove();
    }
    document.querySelector('#browser-tabs').style.display = 'none';
    const show = document.createElement('button');
    show.type = 'button';
    show.setAttribute('aria-label', 'Show tabs');
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.remove();
      document.querySelector('#browser-tabs').style.display = 'block';
    });
    document.body.append(show);

    const activity = document.createElement('button');
    activity.type = 'button';
    activity.setAttribute('aria-label', 'Activity view');
    activity.setAttribute('aria-pressed', 'true');
    document.body.append(activity);

    const row = document.createElement('div');
    row.dataset.appActionSidebarThreadRow = '';
    row.dataset.appActionSidebarThreadTitle = ${JSON.stringify(title)};
    row.setAttribute(
      'data-app-action-sidebar-thread-id',
      'local:${secondThreadId}'
    );
    row.setAttribute('aria-label', ${JSON.stringify(title)});
    row.style.cssText = 'position:fixed;left:10px;top:10px';
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', ${JSON.stringify(title)});
    row.append(button);
    document.body.append(row);
    button.addEventListener('click', () => {
      globalThis.__sameTitleRowClicked = true;
    }, {once: true});
    button.click();
    return true;
  })()`);

  await waitFor(() => cdp.evaluate(
    'globalThis.__sameTitleRowClicked === true',
  ));
  await cdp.evaluate(`
    new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  `);
  const interim = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
    status: globalThis.__codexPlusSkill.status().issueNavigation,
  })`));
  assert.equal(interim.opens, before.opens);
  assert.equal(interim.showTabsClicks, before.showTabsClicks);
  assert.equal(interim.status.repositoryPath, 'example/alpha');

  await cdp.evaluate(`(() => {
    document.querySelector('[data-fixture-main-thread]')?.remove();
    const host = document.createElement('div');
    host.dataset.fixtureMainThread = '';
    host.dataset.pipAnchorHost = 'codex-main-thread';
    host.style.cssText =
      'position:fixed;inset:0;pointer-events:none;';
    const marker = document.createElement('div');
    marker.dataset.aboveComposerConversationId =
      ${JSON.stringify(secondThreadId)};
    host.append(marker);
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'main';
    area.append(host);
    document.querySelector('#root').append(area);
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status().issueNavigation)',
    ));
    return status?.phase === 'opened' &&
      status?.repositoryPath === 'example/beta';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => tab.getAttribute('aria-label')),
    })`)),
    {
      opens: ['https://github.com/example/beta/issues/67'],
      tabs: ['Issue #67 · example/beta'],
    },
  );
});

test('Activity View keeps ambiguous same-title rows closed', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜同名歧义';
  const firstThreadId = '00000000-0000-4000-8000-000000000203';
  const secondThreadId = '00000000-0000-4000-8000-000000000204';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId: firstThreadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: 'https://github.com/example/alpha/issues/67',
      title,
      thread_id: firstThreadId,
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await cdp.evaluate('globalThis.__issueNavigationOpens = []');
  const before = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
  })`));
  await cdp.evaluate(`(() => {
    document.querySelector('[data-fixture-main-thread]')?.remove();
    document.querySelector('#browser-tabs').style.display = 'none';
    const show = document.createElement('button');
    show.type = 'button';
    show.setAttribute('aria-label', 'Show tabs');
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.remove();
      document.querySelector('#browser-tabs').style.display = 'block';
    });
    document.body.append(show);

    const activity = document.createElement('button');
    activity.type = 'button';
    activity.setAttribute('aria-label', 'Activity view');
    activity.setAttribute('aria-pressed', 'true');
    document.body.append(activity);

    const summary = document.createElement('button');
    summary.type = 'button';
    summary.dataset.slot = 'thread-summary-panel-item-button';
    const label = document.createElement('span');
    label.dataset.slot = 'thread-summary-panel-item-label';
    label.textContent = ${JSON.stringify(title)};
    summary.append(label);
    summary['__reactFiber$fixture'] = {
      memoizedProps: {
        task: {
          id: ${JSON.stringify(firstThreadId)},
          kind: 'codex',
          target: 'local',
        },
      },
      return: null,
    };
    document.body.append(summary);

    for (const [index, threadId] of [
      [0, ${JSON.stringify(firstThreadId)}],
      [1, ${JSON.stringify(secondThreadId)}],
    ]) {
      const row = document.createElement('div');
      row.dataset.appActionSidebarThreadRow = '';
      row.dataset.appActionSidebarThreadTitle = ${JSON.stringify(title)};
      row.setAttribute(
        'data-app-action-sidebar-thread-id',
        'local:' + threadId
      );
      row.setAttribute('aria-label', ${JSON.stringify(title)});
      row.style.cssText =
        'position:fixed;left:10px;top:' + (10 + index * 30) + 'px';
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-label', ${JSON.stringify(title)});
      row.append(button);
      document.body.append(row);
      if (index === 0) {
        row.querySelector('button').click();
      }
    }
    return true;
  })()`);
  await cdp.evaluate(`
    new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  `);
  const after = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
    status: globalThis.__codexPlusSkill.status().issueNavigation,
  })`));
  assert.equal(after.opens, before.opens);
  assert.equal(after.showTabsClicks, before.showTabsClicks);
  assert.notEqual(after.status.lastResult, 'selected');
  assert.notEqual(after.status.lastResult, 'opened');
});

test('collapsed Activity View retains the canonical redirect claim', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜Activity 当前任务重开';
  const threadId = '00000000-0000-4000-8000-000000000194';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: 'https://github.com/example/alpha/issues/67',
      title,
      thread_id: threadId,
    },
  });
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: 'https://github.com/example/alpha/pull/67',
    finalLabel: 'Pull #67 · example/alpha',
    urlReadableAtNavigation: true,
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  await waitFor(() => cdp.evaluate(
    "globalThis.__delayedTabNavigation.finalURL === 'https://github.com/example/alpha/pull/67'",
  ));
  await cdp.evaluate('globalThis.__codexPlusSkill.status()');
  const initial = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
  })`));

  await cdp.evaluate(`(() => {
    document.querySelector('#browser-tabs').style.display = 'none';
    const show = document.createElement('button');
    show.type = 'button';
    show.id = 'collapsed-show-tabs';
    show.setAttribute('aria-label', 'Show tabs');
    show.textContent = 'Show tabs';
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.remove();
      document.querySelector('#browser-tabs').style.display = 'block';
    });
    document.body.append(show);

    const activity = document.createElement('button');
    activity.type = 'button';
    activity.setAttribute('aria-label', 'Activity view');
    activity.setAttribute('aria-pressed', 'true');
    activity.textContent = 'Activity view';
    document.body.append(activity);

    const summary = document.createElement('button');
    summary.type = 'button';
    summary.dataset.slot = 'thread-summary-panel-item-button';
    summary.style.cssText = 'position:fixed;left:10px;top:10px';
    const label = document.createElement('span');
    label.dataset.slot = 'thread-summary-panel-item-label';
    label.textContent = ${JSON.stringify(title)};
    summary.append(label);
    summary['__reactFiber$fixture'] = {
      memoizedProps: {
        task: {
          id: ${JSON.stringify(threadId)},
          kind: 'codex',
          target: 'local',
        },
      },
      return: null,
    };
    document.body.append(summary);
    return true;
  })()`);
  await cdp.evaluate('globalThis.__codexPlusSkill.status()');
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-slot="thread-summary-panel-item-button"]'
    ).click();
    return true;
  })()`);

  await waitFor(async () => {
    const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
      browserTabsVisible:
        document.querySelector('#browser-tabs').style.display !== 'none',
      status: globalThis.__codexPlusSkill.status().issueNavigation,
    })`));
    return state.browserTabsVisible &&
      ['selected', 'switched', 'opened'].includes(state.status?.lastResult);
  });
  const reopened = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        label: tab.getAttribute('aria-label'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.equal(reopened.opens, initial.opens);
  assert.equal(reopened.showTabsClicks, initial.showTabsClicks + 1);
  assert.deepEqual(reopened.tabs, [{
    label: 'Pull #67 · example/alpha',
    selected: 'true',
  }]);
});

test('a clicked summary does not prove the current main identity', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜Activity 当前任务重开';
  const threadId = '00000000-0000-4000-8000-000000000194';
  const nextThreadId = '00000000-0000-4000-8000-000000000999';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    mainThreadId: '',
    bindings: {
      [nextThreadId]: {
        issue: 'https://github.com/example/beta/issues/67',
        title,
        thread_id: nextThreadId,
      },
    },
    catalogCwd: '/work/alpha',
    binding: {
      issue: 'https://github.com/example/alpha/issues/67',
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened';
  });
  const initial = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    showTabsClicks: globalThis.__showTabsClicks,
  })`));

  await cdp.evaluate(`(() => {
    document.querySelector('#browser-tabs').style.display = 'none';
    const show = document.createElement('button');
    show.type = 'button';
    show.id = 'collapsed-show-tabs';
    show.setAttribute('aria-label', 'Show tabs');
    show.textContent = 'Show tabs';
    show.addEventListener('click', () => {
      globalThis.__showTabsClicks++;
      show.remove();
      document.querySelector('#browser-tabs').style.display = 'block';
    });
    document.body.append(show);

    const activity = document.createElement('button');
    activity.type = 'button';
    activity.setAttribute('aria-label', 'Activity view');
    activity.setAttribute('aria-pressed', 'true');
    activity.textContent = 'Activity view';
    document.body.append(activity);

    const summary = document.createElement('button');
    summary.type = 'button';
    summary.dataset.slot = 'thread-summary-panel-item-button';
    summary.style.cssText = 'position:fixed;left:10px;top:10px';
    const label = document.createElement('span');
    label.dataset.slot = 'thread-summary-panel-item-label';
    label.textContent = ${JSON.stringify(title)};
    summary.append(label);
    summary['__reactFiber$fixture'] = {
      memoizedProps: {
        task: {
          id: ${JSON.stringify(nextThreadId)},
          kind: 'codex',
          target: 'local',
        },
      },
      return: null,
    };
    document.body.append(summary);

    const row = document.createElement('div');
    row.dataset.appActionSidebarThreadRow = '';
    row.dataset.appActionSidebarThreadTitle = ${JSON.stringify(title)};
    row.setAttribute(
      'data-app-action-sidebar-thread-id',
      'local:${nextThreadId}'
    );
    row.setAttribute('aria-label', ${JSON.stringify(title)});
    document.body.append(row);
    return true;
  })()`);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-slot="thread-summary-panel-item-button"]'
    ).click();
    return true;
  })()`);

  await cdp.evaluate(`
    new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  `);
  await wait(350);
  const after = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.slice(),
    showTabsClicks: globalThis.__showTabsClicks,
  })`));
  assert.deepEqual(
    after.opens.map(({url}) => url),
    ['https://github.com/example/alpha/issues/67'],
  );
  assert.equal(after.showTabsClicks, initial.showTabsClicks);
});

test('switching tasks preserves a redirect claim while its webview remains', async t => {
  const {cdp} = await launchRuntime(t);
  const firstTitle = '主管｜业务部';
  const secondTitle = '主管｜财务部';
  await installIssueNavigationFixture(cdp, {title: firstTitle});
  await installDelayedBrowserTabBehavior(cdp, {
    finalURL: 'https://github.com/smart-shadow/Business/pull/1',
    finalLabel: 'Pull #1 · smart-shadow/Business',
    urlReadableAtNavigation: true,
  });
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status().issueNavigation)',
    ));
    return status?.taskTitle === firstTitle && status?.phase === 'opened';
  });
  await waitFor(() => cdp.evaluate(
    "globalThis.__delayedTabNavigation.finalURL === " +
    "'https://github.com/smart-shadow/Business/pull/1'",
  ));

  const first = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    tabID: document.querySelector(
      '#browser-tabs [role="tab"]'
    )?.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
    webviews: [...document.querySelectorAll(
      'webview[data-browser-sidebar-browser-tab-id]'
    )].map(view => view.getAttribute(
      'data-browser-sidebar-browser-tab-id'
    )),
  })`));
  assert.equal(first.opens, 1);

  await cdp.evaluate(`(() => {
    const shell = document.querySelector(
      '#browser-tabs [data-tab-id="' + ${JSON.stringify(first.tabID)} + '"]'
    );
    globalThis.__firstTaskTabShell = shell;
    shell.remove();
    document.title = ${JSON.stringify(secondTitle)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status().issueNavigation)',
    ));
    return status?.taskTitle === secondTitle && status?.phase === 'opened';
  });
  const second = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens.length,
    tabIDs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => tab.closest('[data-tab-id]')?.getAttribute('data-tab-id')),
    webviews: [...document.querySelectorAll(
      'webview[data-browser-sidebar-browser-tab-id]'
    )].map(view => view.getAttribute(
      'data-browser-sidebar-browser-tab-id'
    )),
  })`));
  assert.equal(second.opens, 2);
  assert.equal(
    second.webviews.includes(first.tabID),
    true,
    'the first task webview must stay mounted'
  );

  await cdp.evaluate(`(() => {
    const shell = document.querySelector(
      '#browser-tabs [data-tab-id="' + ${JSON.stringify(second.tabIDs[0])} + '"]'
    );
    globalThis.__secondTaskTabShell = shell;
    shell.remove();
    document.querySelector('#browser-tabs').append(
      globalThis.__firstTaskTabShell
    );
    document.title = ${JSON.stringify(firstTitle)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status().issueNavigation)',
    ));
    return status?.taskTitle === firstTitle &&
      ['selected', 'switched', 'opened'].includes(status?.lastResult);
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.length,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: 2,
      tabs: [{id: first.tabID, selected: 'true'}],
    },
  );
});

test('a deep-linked specialist recovers a unique visible message thread identity', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #728｜五列 Project 状态机与 Lean 验收';
  const threadId = '00000000-0000-4000-8000-000000000728';
  const targetURL = 'https://github.com/smart-shadow/Cabinet/issues/728';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    mainThreadId: '',
    catalogCwd: '/work/smart-shadow',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    const area = document.createElement('div');
    area.dataset.appShellFocusArea = 'main';
    area.style.cssText =
      'position:fixed;left:10px;top:10px;width:600px;height:60px';
    const message = document.createElement('div');
    message.setAttribute(
      'data-response-update-thread',
      ${JSON.stringify(threadId)}
    );
    message.setAttribute(
      'data-response-update-item',
      'msg_deep_link_fixture'
    );
    message.textContent = '当前任务正文';
    message.style.cssText = 'width:600px;height:40px';
    area.append(message);
    document.body.append(area);
    return true;
  })()`);

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [targetURL],
      tabs: [{id: 'browser-tab-1', selected: 'true'}],
    },
  );
});

test('a remounted unique target tab is reused without opening another', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜重挂载标签复用';
  const threadId = '00000000-0000-4000-8000-000000000729';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '保留中的 Issue #67 主题 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const tabID = shell.getAttribute('data-tab-id');
    globalThis.__activateBrowserTab(shell.querySelector('[role="tab"]'));
    shell.remove();
    setTimeout(() => {
      document.querySelector('#browser-tabs').append(shell);
    }, 350);
    globalThis.__remountedTabID = tabID;
    return true;
  })()`);

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabID: globalThis.__remountedTabID,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [],
      tabID: 'browser-tab-1',
      tabs: [{id: 'browser-tab-1', selected: 'true'}],
    },
  );
});

test('a late readable webview URL still reuses its existing tab', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜URL 晚到复用';
  const threadId = '00000000-0000-4000-8000-000000000731';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    const webview = [...document.querySelectorAll(
      '#browser-pages webview[data-browser-sidebar-browser-tab-id]'
    )].at(-1);
    const originalGetURL = webview.getURL;
    let readable = false;
    webview.getURL = () => {
      if (!readable) throw new Error('webview-not-ready');
      return originalGetURL();
    };
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    setTimeout(() => {
      readable = true;
    }, 350);
    return true;
  })()`);

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });

  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [],
      tabs: [{id: 'browser-tab-1', selected: 'true'}],
    },
  );
});

test('multiple target tabs are reported and not duplicated', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜多个同目标标签';
  const threadId = '00000000-0000-4000-8000-000000000730';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    const tabs = [...document.querySelectorAll('#browser-tabs [role="tab"]')];
    globalThis.__activateBrowserTab(tabs[1]);
    return true;
  })()`);

  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult ===
      'multiple-target-tabs';
  });

  const state = JSON.parse(await cdp.evaluate(`JSON.stringify({
    opens: globalThis.__issueNavigationOpens,
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.deepEqual(state.opens, []);
  assert.equal(state.status.tabMatchCount, 2);
  assert.deepEqual(state.status.tabMatchIDs, [
    'browser-tab-1',
    'browser-tab-2',
  ]);
  assert.deepEqual(state.status.tabMatchURLs, [targetURL, targetURL]);
  assert.deepEqual(state.status.tabMatchSources, [
    ['url', 'webview'],
    ['url', 'webview'],
  ]);
  assert.deepEqual(state.tabs, [
    {id: 'browser-tab-1', selected: 'false'},
    {id: 'browser-tab-2', selected: 'true'},
  ]);
});

test('an unrelated unreadable tab does not block Issue navigation', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜无关加载标签不阻塞';
  const threadId = '00000000-0000-4000-8000-000000000199';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    globalThis.__addBrowserTab(
      'https://example.test/unrelated',
      'Unrelated'
    );
    const shell = [...document.querySelectorAll(
      '#browser-tabs [data-tab-id]'
    )].at(-1);
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.getURL = () => {
      throw new Error('webview-not-ready');
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens.map(item => item.url))',
    )),
    [targetURL],
  );
});

test('an about:blank webview still reuses its existing Issue tab', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜about blank 复用';
  const threadId = '00000000-0000-4000-8000-000000000733';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      'Issue #67 · example/alpha'
    );
    const webview = [...document.querySelectorAll(
      '#browser-pages webview[data-browser-sidebar-browser-tab-id]'
    )].at(-1);
    const originalGetURL = webview.getURL;
    let readable = false;
    webview.getURL = () => readable ? originalGetURL() : 'about:blank';
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    setTimeout(() => {
      readable = true;
    }, 350);
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('an existing Issue tab from another task is reused by its URL', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜跨任务复用目标标签';
  const threadId = '00000000-0000-4000-8000-000000000735';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '保留中的 Issue #67 主题 · Issue #67 · example/alpha'
    );
    const shell = [...document.querySelectorAll(
      '#browser-tabs [data-tab-id]'
    )].at(-1);
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [],
      tabs: [{id: 'browser-tab-1', selected: 'true'}],
    },
  );
});

test('an existing Issue tab from another task is reused by its title while its URL loads', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜跨任务晚到标题复用';
  const threadId = '00000000-0000-4000-8000-000000000736';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '保留中的 Issue #67 主题 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    let ready = false;
    webview.getURL = () => {
      if (ready) return ${JSON.stringify(targetURL)};
      throw new Error('webview-not-ready');
    };
    setTimeout(() => {
      ready = true;
    }, 350);
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'selected';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens,
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [],
      tabs: [{id: 'browser-tab-1', selected: 'true'}],
    },
  );
});

test('a label-only tab that loads another Issue is replaced by the target', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜错页标签重新打开';
  const threadId = '00000000-0000-4000-8000-000000000737';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '旧页面 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    let destination = '';
    webview.getURL = () => {
      if (!destination) throw new Error('webview-not-ready');
      return destination;
    };
    setTimeout(() => {
      destination = 'https://github.com/example/alpha/issues/99';
    }, 350);
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'opened';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [targetURL],
      tabs: [
        {id: 'browser-tab-1', selected: 'false'},
        {id: 'browser-tab-2', selected: 'true'},
      ],
    },
  );
});

test('a label-only tab that never resolves is replaced by the target', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜无法确认的旧标签';
  const threadId = '00000000-0000-4000-8000-000000000738';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '旧页面 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    webview.getURL = () => {
      throw new Error('webview-not-ready');
    };
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'opened';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [targetURL],
      tabs: [
        {id: 'browser-tab-1', selected: 'false'},
        {id: 'browser-tab-2', selected: 'true'},
      ],
    },
  );
});

test('a cancelled label-only verification does not poison the next task', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜取消后重新进入';
  const threadId = '00000000-0000-4000-8000-000000000739';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '旧页面 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    webview.getURL = () => {
      throw new Error('webview-not-ready');
    };
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await wait(600);
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await wait(400);
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'opened';
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(`JSON.stringify({
      opens: globalThis.__issueNavigationOpens.map(item => item.url),
      tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
        .map(tab => ({
          id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
          selected: tab.getAttribute('aria-selected'),
        })),
    })`)),
    {
      opens: [targetURL],
      tabs: [
        {id: 'browser-tab-1', selected: 'false'},
        {id: 'browser-tab-2', selected: 'true'},
      ],
    },
  );
});

test('disposal during a label-only verification does not open a stale tab', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜卸载中的旧标签';
  const threadId = '00000000-0000-4000-8000-000000000741';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '旧页面 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    webview.getURL = () => {
      throw new Error('webview-not-ready');
    };
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await wait(600);
  await cdp.evaluate('globalThis.__codexPlusSkill.dispose()');
  await wait(400);
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens)',
    )),
    [],
  );
});

test('a rejected label-only tab does not poison a later revisit', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜拒绝标签重访';
  const threadId = '00000000-0000-4000-8000-000000000740';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab(
      ${JSON.stringify(targetURL)},
      '旧页面 · Issue #67 · example/alpha'
    );
    const shell = document.querySelector('#browser-tabs [data-tab-id]');
    const webview = document.querySelector(
      'webview[data-browser-sidebar-browser-tab-id="' +
      shell.dataset.tabId + '"]'
    );
    webview.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-task-conversation'
    );
    webview.getURL = () => {
      throw new Error('webview-not-ready');
    };
    globalThis.__activateBrowserTab(
      document.querySelector('#browser-tabs [role="tab"]')
    );
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'opened';
  });
  await cdp.evaluate(`(() => {
    document.title = '普通任务';
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.lastResult === 'ordinary-task';
  });
  await cdp.evaluate(`(() => {
    document.title = ${JSON.stringify(title)};
    window.dispatchEvent(new Event('popstate'));
    return true;
  })()`);
  await wait(600);
  const revisited = JSON.parse(await cdp.evaluate(`JSON.stringify({
    status: globalThis.__codexPlusSkill.status().issueNavigation,
    opens: globalThis.__issueNavigationOpens.map(item => item.url),
    tabs: [...document.querySelectorAll('#browser-tabs [role="tab"]')]
      .map(tab => ({
        id: tab.closest('[data-tab-id]')?.getAttribute('data-tab-id'),
        selected: tab.getAttribute('aria-selected'),
      })),
  })`));
  assert.equal(revisited.status.lastResult, 'selected');
  assert.deepEqual(
    {opens: revisited.opens, tabs: revisited.tabs},
    {
      opens: [targetURL],
      tabs: [
        {id: 'browser-tab-1', selected: 'false'},
        {id: 'browser-tab-2', selected: 'true'},
      ],
    },
  );
});

test('a hidden other-conversation cache does not become the target tab', async t => {
  const {cdp} = await launchRuntime(t);
  const title = '专员 #67｜隐藏缓存不冒充目标';
  const threadId = '00000000-0000-4000-8000-000000000734';
  const targetURL = 'https://github.com/example/alpha/issues/67';
  await installIssueNavigationFixture(cdp, {
    title,
    threadId,
    catalogCwd: '/work/alpha',
    binding: {
      issue: targetURL,
      title,
      thread_id: threadId,
    },
  });
  await cdp.evaluate(`(() => {
    document.querySelector('#show-tabs').style.display = 'none';
    document.querySelector('#right-panel-fixture').style.display = 'block';
    document.querySelector('#browser-tabs').style.display = 'block';
    globalThis.__addBrowserTab('https://example.test/current', 'Current');
    const hidden = document.createElement('webview');
    hidden.setAttribute('data-browser-sidebar-browser-tab-id', 'hidden-cache');
    hidden.setAttribute(
      'data-browser-sidebar-conversation-id',
      'other-conversation'
    );
    hidden.getURL = () => ${JSON.stringify(targetURL)};
    document.querySelector('#browser-pages').append(hidden);
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__codexPlusSkill.status())',
    ));
    return status.issueNavigation?.phase === 'opened' &&
      status.issueNavigation?.targetURL === targetURL;
  });
  assert.deepEqual(
    JSON.parse(await cdp.evaluate(
      'JSON.stringify(globalThis.__issueNavigationOpens.map(item => item.url))',
    )),
    [targetURL],
  );
});
