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
    '../skill/runtime/project-order.js',
  ),
  'utf8',
);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function project(name, body = '') {
  return `
    <div role="listitem">
      <div>
        <div data-sidebar-project-container-id="project:${name}" role="listitem" aria-label="${name}">
          <div data-app-action-sidebar-project-label="${name}"
            data-app-action-sidebar-project-id="${name}"
            data-app-action-sidebar-project-row="" aria-label="${name}">
            <span>${name}</span>
            ${body}
          </div>
        </div>
      </div>
    </div>
  `;
}

function threadRow(threadId, label, unread) {
  return `
    <div data-test-thread-row="${label}"
      data-app-action-sidebar-thread-row=""
      data-app-action-sidebar-thread-id="local:${threadId}">
      <span>${label}</span>
      ${unread ? '<span class="sr-only">Unread</span>' : ''}
    </div>
  `;
}

function section(title, rows) {
  return `
    <div>
      <button type="button" data-app-action-sidebar-section-toggle>
        <span>${title}</span>
      </button>
      <div role="list" style="display:flex;flex-direction:column">
        ${rows.join('')}
      </div>
    </div>
  `;
}

const UNREAD = '<span aria-hidden="true" class="block size-2 shrink-0 rounded-full bg-accent"></span>';
const WORKING = '<span role="status" aria-label="Working"><span data-loading-indicator></span></span>';
const BOOTSTRAP = {
  catalogEntries: [
    {
      hostId: 'local',
      threadId: '00000000-0000-4000-8000-000000000001',
      cwd: '/work/unread-a',
      sourceUpdatedAt: 300,
      sourceRecencyAt: 300,
    },
    {
      hostId: 'local',
      threadId: '00000000-0000-4000-8000-000000000002',
      cwd: '/work/unread-b',
      sourceUpdatedAt: 200,
      sourceRecencyAt: 200,
    },
    {
      hostId: 'local',
      threadId: '00000000-0000-4000-8000-000000000003',
      cwd: '/work/idle-a',
      sourceUpdatedAt: 500,
      sourceRecencyAt: 500,
    },
    {
      hostId: 'local',
      threadId: '00000000-0000-4000-8000-000000000004',
      cwd: '/work/idle-b',
      sourceUpdatedAt: 100,
      sourceRecencyAt: 100,
    },
  ],
  workspaceRootOptions: {
    labels: Object.fromEntries([
      'attention',
      'unread-a',
      'unread-b',
      'working',
      'idle-a',
      'idle-b',
      'idle-unknown',
      'pinned-idle',
      'pinned-unread',
    ].map(label => ['/work/' + label, label])),
  },
};

const FIXTURE = `
  <div id="sidebar">
    <div data-sidebar-navigation-root></div>
    <div data-app-action-sidebar-scroll style="height:120px;overflow:auto">
      ${section('Projects', [
        project('idle-unknown'),
        project('unread-b', UNREAD),
        project('working', WORKING),
        project('idle-b'),
        project('attention', '<span role="status" aria-label="Needs input"></span>'),
        project('idle-a'),
        project('unread-a', UNREAD),
      ])}
      ${section('Pinned', [
        project('pinned-idle'),
        project('pinned-unread', UNREAD),
      ])}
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
    const id = this.nextID;
    this.nextID += 1;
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
  const profile = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-project-order-'));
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

async function prepareProjectInteraction(cdp) {
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return ${JSON.stringify(BOOTSTRAP)};
      },
    };
    for (const header of document.querySelectorAll(
      '[data-app-action-sidebar-project-label]'
    )) {
      header.setAttribute('aria-expanded', 'false');
      header.addEventListener('click', () => {
        const opened = header.getAttribute('aria-expanded') !== 'true';
        header.setAttribute('aria-expanded', String(opened));
        if (opened) {
          header.querySelector(
            'span[aria-hidden="true"].bg-accent'
          )?.remove();
        }
      });
    }
    const outside = document.createElement('button');
    outside.id = 'outside-action';
    outside.textContent = 'outside';
    document.body.append(outside);
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () =>
    (await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder?.status?.().phase',
    )) === 'active',
  );
}

function visibleOrderExpression(title) {
  return `(() => {
    const section = [...document.querySelectorAll(
      '[data-app-action-sidebar-section-toggle]'
    )].find(toggle => toggle.innerText.trim() === ${JSON.stringify(title)});
    const list = section?.parentElement?.querySelector('[role="list"]');
    return [...(list?.children ?? [])]
      .filter(item => item.querySelector('[data-sidebar-project-container-id]'))
      .map(item => item.querySelector(
        '[data-app-action-sidebar-project-label]'
      ).getAttribute('data-app-action-sidebar-project-label'));
  })()`;
}

test('Projects prioritizes pending and unread work, then uses update time', async t => {
  const cdp = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {
          catalogEntries: [
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000001',
              cwd: '/work/unread-a',
              sourceUpdatedAt: 300,
              sourceRecencyAt: 300,
            },
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000002',
              cwd: '/work/unread-b',
              sourceUpdatedAt: 200,
              sourceRecencyAt: 200,
            },
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000003',
              cwd: '/work/idle-a',
              sourceUpdatedAt: 500,
              sourceRecencyAt: 500,
            },
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000004',
              cwd: '/work/idle-b',
              sourceUpdatedAt: 100,
              sourceRecencyAt: 100,
            },
          ],
          workspaceRootOptions: {
            labels: {
              '/work/attention': 'attention',
              '/work/unread-a': 'unread-a',
              '/work/unread-b': 'unread-b',
              '/work/working': 'working',
              '/work/idle-a': 'idle-a',
              '/work/idle-b': 'idle-b',
              '/work/idle-unknown': 'idle-unknown',
              '/work/pinned-idle': 'pinned-idle',
              '/work/pinned-unread': 'pinned-unread',
            },
          },
        };
      },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () =>
    (await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder?.status?.().phase',
    )) === 'active',
  );

  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    [
      'attention',
      'working',
      'unread-a',
      'unread-b',
      'idle-a',
      'idle-b',
      'idle-unknown',
    ],
  );
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Pinned')),
    ['pinned-idle', 'pinned-unread'],
  );

  const status = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status()',
  );
  assert.equal(status.installed, true);
  assert.equal(status.protocol, 1);
  assert.equal(status.catalog.entries, 4);
  assert.equal(
    status.details.find(project => project.label === 'unread-a').source,
    'catalog',
  );
  assert.equal(
    status.details.find(project => project.label === 'idle-unknown').source,
    'none',
  );
});

test('native thread-row unread fills an empty app-server read state', async t => {
  const cdp = await launchRuntime(t);
  const threadIds = {
    active: '00000000-0000-4000-8000-000000000041',
    idle: '00000000-0000-4000-8000-000000000042',
    unread: '00000000-0000-4000-8000-000000000043',
  };
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(
      section('Projects', [
        project('unread-only', threadRow(threadIds.unread, 'Unread task', true)),
        project('idle', threadRow(threadIds.idle, 'Idle task', false)),
        project('active', threadRow(threadIds.active, 'Active task', false)),
      ]),
    )};
    const groups = {
      active: {
        label: 'active',
        projectId: 'project:active',
        threadKeys: ['local:${threadIds.active}'],
      },
      idle: {
        label: 'idle',
        projectId: 'project:idle',
        threadKeys: ['local:${threadIds.idle}'],
      },
      'unread-only': {
        label: 'unread-only',
        projectId: 'project:unread-only',
        threadKeys: ['local:${threadIds.unread}'],
      },
    };
    for (const header of document.querySelectorAll(
      '[data-app-action-sidebar-project-label][data-app-action-sidebar-project-row]'
    )) {
      const label = header.getAttribute(
        'data-app-action-sidebar-project-label'
      );
      header.__reactFiber$test = {
        memoizedProps: {group: groups[label]},
        return: null,
      };
    }
    for (const row of document.querySelectorAll(
      '[data-app-action-sidebar-thread-row]'
    )) {
      row.__reactFiber$test = {
        memoizedProps: {
          isUnread: row.getAttribute(
            'data-app-action-sidebar-thread-id'
          ) === 'local:${threadIds.unread}',
        },
        return: null,
      };
    }
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {
          catalogEntries: [
            {
              hostId: 'local',
              threadId: '${threadIds.active}',
              cwd: '/work/active',
              sourceUpdatedAt: 100,
              sourceRecencyAt: 100,
            },
            {
              hostId: 'local',
              threadId: '${threadIds.idle}',
              cwd: '/work/idle',
              sourceUpdatedAt: 900,
              sourceRecencyAt: 900,
            },
            {
              hostId: 'local',
              threadId: '${threadIds.unread}',
              cwd: '/work/unread-only',
              sourceUpdatedAt: 500,
              sourceRecencyAt: 500,
            },
          ],
          workspaceRootOptions: {
            labels: {
              '/work/active': 'active',
              '/work/idle': 'idle',
              '/work/unread-only': 'unread-only',
            },
          },
        };
      },
      async sendMessageFromView(message) {
        const request = message.request;
        const ids = request.params?.includedThreadIds ?? [];
        const response = {
          id: request.id,
          result: {
            data: ids.map(id => ({
              id,
              recencyAt: id === '${threadIds.active}'
                ? 100
                : id === '${threadIds.idle}'
                  ? 900
                  : 500,
              status: id === '${threadIds.active}'
                ? {activeFlags: [], type: 'active'}
                : {type: 'idle'},
              updatedAt: id === '${threadIds.active}'
                ? 100
                : id === '${threadIds.idle}'
                  ? 900
                  : 500,
            })),
            readStates: Object.fromEntries(ids.map(id => [
              id,
              {firstUnread: null, revision: 'initial:' + id},
            ])),
          },
        };
        queueMicrotask(() => window.dispatchEvent(new MessageEvent(
          'message',
          {data: {hostId: 'local', message: response, type: 'mcp-response'}},
        )));
        return undefined;
      },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    );
    return status.phase === 'active' &&
      status.threadStatus.ready &&
      JSON.stringify(
        await cdp.evaluate(visibleOrderExpression('Projects')),
      ) === JSON.stringify(['active', 'unread-only', 'idle']);
  });
  const status = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status()',
  );
  const unread = status.details.find(project => project.label === 'unread-only');
  assert.equal(unread.priority, 2);
  assert.equal(unread.unread, true);

  await cdp.evaluate(`(() => {
    const row = document.querySelector(
      '[data-test-thread-row="Unread task"]'
    );
    row.__reactFiber$test.memoizedProps.isUnread = false;
    row.classList.add('is-read');
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify(['active', 'idle', 'unread-only']),
  );
});

test('live changes promote new work, reading demotes it, and dispose restores layout', async t => {
  const cdp = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {
          catalogEntries: [
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000001',
              cwd: '/work/unread-a',
              sourceUpdatedAt: 300,
              sourceRecencyAt: 300,
            },
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000002',
              cwd: '/work/unread-b',
              sourceUpdatedAt: 200,
              sourceRecencyAt: 200,
            },
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000003',
              cwd: '/work/idle-a',
              sourceUpdatedAt: 500,
              sourceRecencyAt: 500,
            },
            {
              hostId: 'local',
              threadId: '00000000-0000-4000-8000-000000000004',
              cwd: '/work/idle-b',
              sourceUpdatedAt: 100,
              sourceRecencyAt: 100,
            },
          ],
          workspaceRootOptions: {
            labels: Object.fromEntries([
              'attention',
              'unread-a',
              'unread-b',
              'working',
              'idle-a',
              'idle-b',
              'idle-unknown',
              'pinned-idle',
              'pinned-unread',
            ].map(label => ['/work/' + label, label])),
          },
        };
      },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () =>
    (await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder?.status?.().phase',
    )) === 'active',
  );
  await cdp.evaluate(`(() => {
    document.querySelector('[data-app-action-sidebar-scroll]').scrollTop = 40;
    return true;
  })()`);

  await cdp.evaluate(`(() => {
    const header = document.querySelector(
      '[data-app-action-sidebar-project-label="idle-unknown"]'
    );
    header.insertAdjacentHTML(
      'beforeend',
      '<span aria-hidden="true" class="rounded-full bg-accent" style="width:8px;height:8px"></span>'
    );
    return true;
  })()`);
  await waitFor(async () =>
    (await cdp.evaluate(visibleOrderExpression('Projects'))).indexOf(
      'idle-unknown',
    ) === 2,
  );
  assert.equal(
    await cdp.evaluate(
      "document.querySelector('[data-app-action-sidebar-scroll]').scrollTop",
    ),
    40,
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="idle-unknown"] ' +
      'span[aria-hidden="true"].bg-accent'
    ).remove();
    return true;
  })()`);
  await waitFor(async () =>
    (await cdp.evaluate(visibleOrderExpression('Projects'))).indexOf(
      'idle-unknown',
    ) >= 4,
  );

  const finalOrder = await cdp.evaluate(visibleOrderExpression('Projects'));
  assert.ok(
    finalOrder.indexOf('idle-unknown') >
      finalOrder.indexOf('working'),
    'reading removes the unread class',
  );
  assert.ok(
    finalOrder.indexOf('idle-unknown') <
      finalOrder.indexOf('idle-a'),
    'the observed update time still ranks the project among idle work',
  );

  const disposed = await cdp.evaluate(`(() => {
    globalThis.__codexPlusProjectOrder.dispose();
    return {
      runtime: Boolean(globalThis.__codexPlusProjectOrder),
      marked: document.querySelectorAll(
        '[data-codex-plus-project-order]'
      ).length,
      inline: [...document.querySelectorAll(
        '[data-sidebar-project-container-id]'
      )].some(project =>
        project.parentElement.parentElement.style.order.length > 0),
      restored: [...document.querySelector(
        '#sidebar [role="list"]'
      ).children].map(item => item.querySelector(
        '[data-app-action-sidebar-project-label]'
      )?.getAttribute('data-app-action-sidebar-project-label')).filter(Boolean),
    };
  })()`);
  assert.equal(disposed.runtime, false);
  assert.equal(disposed.marked, 0);
  assert.equal(disposed.inline, false);
  assert.deepEqual(disposed.restored, [
    'idle-unknown',
    'unread-b',
    'working',
    'idle-b',
    'attention',
    'idle-a',
    'unread-a',
  ]);
});

test('reordering clears the native sidebar navigation cache', async t => {
  const cdp = await launchRuntime(t);
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(FIXTURE)};
    const navigationRoot = document.querySelector(
      '[data-sidebar-navigation-root]'
    );
    const cacheRef = {
      current: {
        row: null,
        rows: [],
        visited: new Set(),
        keyboardSequenceActive: false,
      },
    };
    const hook = value => ({memoizedState: value, next: null});
    const hookZero = hook({current: null});
    const hookOne = hook({current: null});
    const hookTwo = hook(cacheRef);
    hookZero.next = hookOne;
    hookOne.next = hookTwo;
    const component = {
      memoizedProps: {sidebarRef: {current: navigationRoot}},
      memoizedState: hookZero,
      child: null,
      sibling: null,
      return: null,
    };
    const host = {
      memoizedProps: {},
      memoizedState: null,
      child: null,
      sibling: null,
      return: component,
    };
    navigationRoot.__reactFiber$test = host;

    const navigation = document.createElement('div');
    navigation.innerHTML = [
      '<button data-sidebar-cycle-item aria-current="page">A</button>',
      '<button data-sidebar-cycle-item>B</button>',
      '<button data-sidebar-cycle-item>C</button>',
      '<button data-sidebar-cycle-item>D</button>',
    ].join('');
    document.querySelector('#sidebar').append(navigation);
    globalThis.__cpNavigationCache = cacheRef;
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {catalogEntries: [], workspaceRootOptions: {labels: {}}};
      },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () =>
    (await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder?.status?.().phase',
    )) === 'active',
  );
  assert.equal(
    await cdp.evaluate('globalThis.__cpNavigationCache.current'),
    null,
  );

  await cdp.evaluate(`(() => {
    const items = [...document.querySelectorAll('[data-sidebar-cycle-item]')];
    globalThis.__cpNavigationCache.current = {
      row: items[0],
      rows: [items[0], items[2], items[1], items[3]],
      visited: new Set([items[0]]),
      keyboardSequenceActive: false,
    };
    document.querySelector(
      '[data-app-action-sidebar-project-label="idle-unknown"]'
    ).insertAdjacentHTML(
      'beforeend',
      '<span aria-hidden="true" class="rounded-full bg-accent" ' +
      'style="width:8px;height:8px"></span>'
    );
    return true;
  })()`);
  await waitFor(async () =>
    (await cdp.evaluate('globalThis.__cpNavigationCache.current')) === null,
  );

  await cdp.evaluate(`(() => {
    const items = [...document.querySelectorAll('[data-sidebar-cycle-item]')];
    globalThis.__cpNavigationCache.current = {
      row: items[0],
      rows: items,
      visited: new Set([items[0]]),
      keyboardSequenceActive: false,
    };
    items[0].removeAttribute('aria-current');
    items[1].setAttribute('aria-current', 'page');
    return true;
  })()`);
  await waitFor(async () =>
    (await cdp.evaluate('globalThis.__cpNavigationCache.current')) === null,
  );

  const picked = await cdp.evaluate(`(() => {
    window.addEventListener('message', event => {
      if (event.data?.type !== 'run-command' ||
          event.data.id !== 'nextThread') {
        return;
      }
      const items = [
        ...document.querySelectorAll('[data-sidebar-cycle-item]')
      ];
      const cached = globalThis.__cpNavigationCache.current;
      const rows = cached?.rows ?? items;
      const current = items.find(
        item => item.getAttribute('aria-current') === 'page'
      );
      const target = rows[rows.indexOf(current) + 1];
      globalThis.__cpNavigationPicked = target?.textContent ?? null;
    }, {once: true});
    window.dispatchEvent(new MessageEvent('message', {
      data: {type: 'run-command', id: 'nextThread'},
      origin: location.origin,
      source: window,
    }));
    return globalThis.__cpNavigationPicked;
  })()`);
  assert.equal(picked, 'C');
});

test('opening a project keeps its row stable until the interaction ends', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    ).click();
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
    'opening a project must not reorder the clicked row',
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="idle-unknown"]'
    ).insertAdjacentHTML(
      'beforeend',
      '<span aria-hidden="true" class="rounded-full bg-accent" ' +
      'style="width:8px;height:8px"></span>'
    );
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
    'background changes stay deferred while the project is open',
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    ).click();
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'idle-unknown',
      'unread-b',
      'idle-a',
      'unread-a',
      'idle-b',
    ]),
  );
});

test('switching projects keeps the next click target fixed', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="unread-b"]'
    ).click();
    return true;
  })()`);
  await wait(150);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="idle-a"]'
    ).click();
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
    'the clicked destination must stay under the pointer',
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="idle-a"]'
    ).click();
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'unread-a',
      'idle-a',
      'unread-b',
      'idle-b',
      'idle-unknown',
    ]),
  );
});

test('keyboard interaction defers ordering and Escape releases it', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];

  await cdp.evaluate(`(() => {
    const header = document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    );
    header.focus();
    header.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
    }));
    header.setAttribute('aria-expanded', 'true');
    header.querySelector(
      'span[aria-hidden="true"].bg-accent'
    )?.remove();
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    ).dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
    }));
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'unread-b',
      'idle-a',
      'unread-a',
      'idle-b',
      'idle-unknown',
    ]),
  );
});

test('programmatic focus outside does not release; an explicit click does', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];

  await cdp.evaluate(`(() => {
    const header = document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    );
    header.click();
    document.querySelector('#outside-action').focus();
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
    'the same navigation may move focus to the page body',
  );
  const deferred = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status()',
  );
  assert.equal(deferred.phase, 'deferred');
  assert.equal(deferred.interaction, 'project:unread-a');
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.releaseReason, '');

  await cdp.evaluate(`(() => {
    document.querySelector('#outside-action').click();
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'unread-b',
      'idle-a',
      'unread-a',
      'idle-b',
      'idle-unknown',
    ]),
  );
  assert.equal(
    await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status().releaseReason',
    ),
    'click-outside',
  );
});

test('Tab focus leaving the project is an explicit release', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];

  await cdp.evaluate(`(() => {
    const header = document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    );
    header.click();
    header.focus();
    header.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
    }));
    return true;
  })()`);
  await cdp.evaluate(`(() => {
    document.querySelector('#outside-action').focus();
    document.dispatchEvent(new KeyboardEvent('keyup', {
      key: 'Tab',
      bubbles: true,
    }));
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'unread-b',
      'idle-a',
      'unread-a',
      'idle-b',
      'idle-unknown',
    ]),
  );
});

test('an intercepted Tab cannot make a later page focus look like leaving', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];

  await cdp.evaluate(`(() => {
    const header = document.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    );
    header.click();
    header.focus();
    header.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
    }));
    document.dispatchEvent(new KeyboardEvent('keyup', {
      key: 'Tab',
      bubbles: true,
    }));
    return true;
  })()`);
  await wait(150);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
  );

  await cdp.evaluate(`(() => {
    document.querySelector('#outside-action').focus();
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
    'a later programmatic focus must not consume a stale Tab intent',
  );
  assert.equal(
    await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status().phase',
    ),
    'deferred',
  );

  await cdp.evaluate(`(() => {
    document.querySelector('#outside-action').click();
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'unread-b',
      'idle-a',
      'unread-a',
      'idle-b',
      'idle-unknown',
    ]),
  );
});

test('the same project identity outside Projects cannot release the anchor', async t => {
  const cdp = await launchRuntime(t);
  await prepareProjectInteraction(cdp);
  const initial = [
    'attention',
    'working',
    'unread-a',
    'unread-b',
    'idle-a',
    'idle-b',
    'idle-unknown',
  ];
  const duplicate = section('Departments', [project('unread-a')]);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-scroll]'
    ).insertAdjacentHTML('afterbegin', ${JSON.stringify(duplicate)});
    const projectsToggle = [...document.querySelectorAll(
      '[data-app-action-sidebar-section-toggle]'
    )].find(toggle => toggle.innerText.trim() === 'Projects');
    const list = projectsToggle.parentElement.querySelector('[role="list"]');
    list.querySelector(
      '[data-app-action-sidebar-project-label="unread-a"]'
    ).click();
    return true;
  })()`);
  await wait(200);
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    initial,
    'a same-ID row in another section must not end the interaction',
  );

  await cdp.evaluate(`(() => {
    document.querySelector('#outside-action').click();
    return true;
  })()`);
  await waitFor(async () =>
    JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify([
      'attention',
      'working',
      'unread-b',
      'idle-a',
      'unread-a',
      'idle-b',
      'idle-unknown',
    ]),
  );
});

const TABLE_THREAD = {
  attention: '00000000-0000-4000-8000-00000000000a',
  codexPlus: '00000000-0000-4000-8000-00000000000b',
  idle: '00000000-0000-4000-8000-00000000000c',
  smartShadow: '00000000-0000-4000-8000-00000000000d',
  unreadOne: '00000000-0000-4000-8000-00000000000e',
  unreadTwo: '00000000-0000-4000-8000-00000000000f',
  newActive: '00000000-0000-4000-8000-000000000010',
};

const TABLE_DEFINITIONS = [
  {
    id: 'unread-only-2',
    modifiedAt: 400,
    name: 'Unread Only 2',
    status: {type: 'idle'},
    threadId: TABLE_THREAD.unreadTwo,
    unread: true,
    updatedAt: 400,
  },
  {
    id: 'idle',
    modifiedAt: 900,
    name: 'Idle',
    status: {type: 'idle'},
    threadId: TABLE_THREAD.idle,
    unread: false,
    updatedAt: 900,
  },
  {
    id: 'unread-only-1',
    modifiedAt: 500,
    name: 'Unread Only 1',
    status: {type: 'idle'},
    threadId: TABLE_THREAD.unreadOne,
    unread: true,
    updatedAt: 500,
  },
  {
    id: 'codex-plus',
    modifiedAt: 90,
    name: 'Codex Plus',
    status: {type: 'active', activeFlags: []},
    threadId: TABLE_THREAD.codexPlus,
    unread: false,
    updatedAt: 90,
  },
  {
    id: 'smart-shadow',
    modifiedAt: 100,
    name: 'Smart Shadow',
    status: {type: 'active', activeFlags: []},
    threadId: TABLE_THREAD.smartShadow,
    unread: false,
    updatedAt: 100,
  },
  {
    id: 'attention',
    modifiedAt: 10,
    name: 'Attention',
    status: {
      type: 'active',
      activeFlags: ['waitingOnApproval'],
    },
    threadId: TABLE_THREAD.attention,
    unread: false,
    updatedAt: 10,
  },
];

function tableProjectOrderExpression() {
  return `(() => [...document.querySelectorAll(
    '[data-projects-rows] [data-project-row-wrapper]'
  )].map(wrapper => wrapper.dataset.testProject))()`;
}

function visualTableOrderExpression() {
  return `(() => [...document.querySelectorAll(
    '[data-projects-rows] [data-project-row-wrapper]'
  )].map(wrapper => ({
    id: wrapper.dataset.testProject,
    top: wrapper.getBoundingClientRect().top,
  })).sort((left, right) => left.top - right.top).map(item => item.id))()`;
}

function focusedTableItemExpression() {
  return `(() => {
    const active = document.activeElement;
    const wrapper = active?.closest?.('[data-project-row-wrapper]');
    return {
      action: active?.dataset?.action ?? null,
      project: wrapper?.dataset?.testProject ?? null,
    };
  })()`;
}

async function pressKey(cdp, key, code, keyCode) {
  const down = {
    type: 'keyDown',
    key,
    code,
    nativeVirtualKeyCode: keyCode,
    windowsVirtualKeyCode: keyCode,
  };
  if (key === 'Enter') {
    down.text = '\r';
    down.unmodifiedText = '\r';
  }
  await cdp.send('Input.dispatchKeyEvent', down);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    nativeVirtualKeyCode: keyCode,
    windowsVirtualKeyCode: keyCode,
  });
  await wait(60);
}

async function installTableFixture(cdp, definitions = TABLE_DEFINITIONS) {
  await cdp.evaluate(`(() => {
    document.body.innerHTML = [
      '<style>',
      '[data-projects-rows]{display:block}',
      '[data-project-row-wrapper]{display:block;min-height:38px;padding:4px;border:1px solid #ddd}',
      '[data-project-row]{display:flex;gap:8px;align-items:center;min-height:28px}',
      '[data-expanded-content]{min-height:36px;padding:6px}',
      '</style>',
      '<button id="before-table">Before</button>',
      '<div data-projects-rows></div>',
    ].join('');
    const definitions = ${JSON.stringify(definitions)};
    const root = document.querySelector('[data-projects-rows]');
    globalThis.__tableQueries = [];
    globalThis.__tableStatusById = Object.fromEntries(
      definitions.map(definition => [
        definition.threadId,
        definition.status,
      ]),
    );
    globalThis.__tableUnreadById = Object.fromEntries(
      definitions.map(definition => [
        definition.threadId,
        Boolean(definition.unread),
      ]),
    );
    globalThis.__tableUpdatedById = Object.fromEntries(
      definitions.map(definition => [
        definition.threadId,
        definition.updatedAt ?? definition.modifiedAt,
      ]),
    );
    globalThis.__nativeTableOrder = definitions.map(
      definition => definition.id,
    );

    function makeRow(definition) {
      const wrapper = document.createElement('div');
      wrapper.dataset.projectRowWrapper = '';
      wrapper.dataset.testProject = definition.id;
      wrapper.innerHTML = [
        '<div data-project-row>',
        '<span data-project-name></span>',
        '<button type="button" data-action="open">Open</button>',
        '<button type="button" data-action="toggle" aria-expanded="false">Toggle</button>',
        '</div>',
        '<div data-expanded-content hidden>',
        '<button type="button" data-action="child">Child task</button>',
        '</div>',
      ].join('');
      wrapper.querySelector('[data-project-name]').textContent =
        definition.name;
      const row = wrapper.querySelector('[data-project-row]');
      const toggle = wrapper.querySelector('[data-action="toggle"]');
      const content = wrapper.querySelector('[data-expanded-content]');
      if (typeof definition.domUnread === 'boolean') {
        const child = document.createElement('div');
        child.dataset.testThreadRow = definition.id;
        child.dataset.appActionSidebarThreadRow = '';
        child.dataset.appActionSidebarThreadId =
          'local:' + definition.threadId;
        child.innerHTML = '<span>Child task</span>' +
          (definition.domUnread ? '<span class="sr-only">Unread</span>' : '');
        child.__reactFiber$test = {
          memoizedProps: {isUnread: definition.domUnread},
          return: null,
        };
        content.prepend(child);
      }
      row.__reactFiber$test = {
        memoizedProps: {
          row: {
            group: {
              label: definition.name,
              projectId: 'project:' + definition.id,
              threadKeys: ['local:' + definition.threadId],
            },
            modifiedAt: definition.modifiedAt,
            name: definition.name,
          },
        },
        return: null,
      };
      const setExpanded = value => {
        toggle.setAttribute('aria-expanded', String(value));
        content.hidden = !value;
      };
      toggle.addEventListener('click', event => {
        event.stopPropagation();
        setExpanded(toggle.getAttribute('aria-expanded') !== 'true');
      });
      row.addEventListener('click', event => {
        if (event.target.closest('button')) return;
        setExpanded(toggle.getAttribute('aria-expanded') !== 'true');
      });
      wrapper.querySelector('[data-action="open"]').addEventListener(
        'click',
        () => {
          wrapper.dataset.opened = 'true';
        },
      );
      return wrapper;
    }

    globalThis.__makeTableRow = makeRow;
    for (const definition of definitions) root.append(makeRow(definition));

    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {catalogEntries: [], workspaceRootOptions: {labels: {}}};
      },
      async sendMessageFromView(message) {
        const request = message.request;
        const ids = request.params?.includedThreadIds ?? [];
        globalThis.__tableQueries.push({
          ids: [...ids],
          method: request.method,
        });
        let response;
        if (request.method === 'thread/list') {
          const data = ids.map(id => ({
            id,
            recencyAt: globalThis.__tableUpdatedById[id] ?? 1,
            status: globalThis.__tableStatusById[id] ?? {type: 'notLoaded'},
            updatedAt: globalThis.__tableUpdatedById[id] ?? 1,
          }));
          const readStates = Object.fromEntries(ids.map(id => [
            id,
            {
              firstUnread: globalThis.__tableUnreadById[id]
                ? {type: 'threadStart'}
                : null,
              revision: '1',
            },
          ]));
          response = {
            id: request.id,
            result: {data, readStates},
          };
        } else {
          response = {
            id: request.id,
            error: {code: -32601, message: 'Method not found'},
          };
        }
        queueMicrotask(() => window.dispatchEvent(new MessageEvent(
          'message',
          {data: {hostId: 'local', message: response, type: 'mcp-response'}},
        )));
        return undefined;
      },
    };
    return true;
  })()`);
}

async function waitForOrderedTable(cdp, expected) {
  const deadline = Date.now() + 10_000;
  let lastStatus;
  let lastOrder;
  while (Date.now() < deadline) {
    const status = await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    );
    lastStatus = status;
    if (
      status.phase !== 'active' ||
      !status.threadStatus?.ready ||
      status.surfaces?.table?.projects?.length !== expected.length
    ) {
      await wait(100);
      continue;
    }
    const order = await cdp.evaluate(tableProjectOrderExpression());
    lastOrder = order;
    if (JSON.stringify(order) === JSON.stringify(expected)) return;
    await wait(100);
  }
  throw new Error(JSON.stringify({expected, lastOrder, lastStatus}));
}

test('new Projects table keeps visual, DOM, and Tab order aligned', async t => {
  const cdp = await launchRuntime(t);
  await installTableFixture(cdp);
  await cdp.evaluate(RUNTIME);
  const expected = [
    'attention',
    'smart-shadow',
    'codex-plus',
    'unread-only-1',
    'unread-only-2',
    'idle',
  ];
  await waitForOrderedTable(cdp, expected);
  assert.deepEqual(
    await cdp.evaluate(tableProjectOrderExpression()),
    expected,
  );
  assert.deepEqual(
    await cdp.evaluate(visualTableOrderExpression()),
    expected,
  );
  const status = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status()',
  );
  assert.equal(status.threadStatus.queries, 1);
  assert.deepEqual(
    status.surfaces.table.projects.map(project => project.label),
    expected.map(id =>
      TABLE_DEFINITIONS.find(definition => definition.id === id).name),
  );

  await cdp.evaluate(`(() => {
    globalThis.__tabFocuses = [];
    document.querySelector('#before-table').focus();
    return true;
  })()`);
  for (let index = 0; index < expected.length * 2; index += 1) {
    await pressKey(cdp, 'Tab', 'Tab', 9);
    const focus = await cdp.evaluate(focusedTableItemExpression());
    const project = expected[Math.floor(index / 2)];
    const action = index % 2 === 0 ? 'open' : 'toggle';
    assert.deepEqual(
      focus,
      {project, action},
      `Tab ${index + 1} follows visual and DOM order`,
    );
  }

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-test-project="smart-shadow"] [data-action="toggle"]'
    ).focus();
    return true;
  })()`);
  await pressKey(cdp, 'Enter', 'Enter', 13);
  await waitFor(async () =>
    (await cdp.evaluate(`document.querySelector(
      '[data-test-project="smart-shadow"] [data-action="toggle"]'
    ).getAttribute('aria-expanded')`)) === 'true',
  );
  assert.deepEqual(
    await cdp.evaluate(tableProjectOrderExpression()),
    expected,
    'opening a project keeps every row in place',
  );
  assert.deepEqual(
    await cdp.evaluate(focusedTableItemExpression()),
    {project: 'smart-shadow', action: 'toggle'},
  );
  await pressKey(cdp, 'Tab', 'Tab', 9);
  assert.deepEqual(
    await cdp.evaluate(focusedTableItemExpression()),
    {project: 'smart-shadow', action: 'child'},
    'expanded native controls remain in the same project',
  );

  await cdp.evaluate(`(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: {
        hostId: 'local',
        method: 'thread/status/changed',
        params: {
          status: {type: 'idle'},
          threadId: ${JSON.stringify(TABLE_THREAD.smartShadow)},
        },
        type: 'mcp-notification',
      },
    }));
    return true;
  })()`);
  await wait(250);
  assert.deepEqual(
    await cdp.evaluate(tableProjectOrderExpression()),
    expected,
    'background status changes stay deferred while the project is open',
  );
  assert.equal(
    await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status().phase',
    ),
    'deferred',
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-test-project="smart-shadow"] [data-action="toggle"]'
    ).focus();
    return true;
  })()`);
  await pressKey(cdp, 'Enter', 'Enter', 13);
  const afterStatusChange = [
    'attention',
    'codex-plus',
    'unread-only-1',
    'unread-only-2',
    'smart-shadow',
    'idle',
  ];
  await waitForOrderedTable(cdp, afterStatusChange);
  assert.deepEqual(
    await cdp.evaluate(visualTableOrderExpression()),
    afterStatusChange,
  );
  assert.deepEqual(
    await cdp.evaluate(focusedTableItemExpression()),
    {project: 'smart-shadow', action: 'toggle'},
    'reordering preserves the focused native control',
  );

  await cdp.evaluate(`(() => {
    document.querySelector('#before-table').focus();
    return true;
  })()`);
  for (let index = 0; index < afterStatusChange.length * 2; index += 1) {
    await pressKey(cdp, 'Tab', 'Tab', 9);
    const focus = await cdp.evaluate(focusedTableItemExpression());
    const project = afterStatusChange[Math.floor(index / 2)];
    const action = index % 2 === 0 ? 'open' : 'toggle';
    assert.deepEqual(
      focus,
      {project, action},
      `Tab ${index + 1} follows the updated order`,
    );
  }
});

test('the new Projects table reads native child unread state', async t => {
  const cdp = await launchRuntime(t);
  await installTableFixture(cdp, [
    {
      domUnread: false,
      id: 'idle',
      modifiedAt: 900,
      name: 'Idle',
      status: {type: 'idle'},
      threadId: TABLE_THREAD.idle,
      unread: false,
      updatedAt: 900,
    },
    {
      domUnread: true,
      id: 'unread-only',
      modifiedAt: 500,
      name: 'Unread Only',
      status: {type: 'idle'},
      threadId: TABLE_THREAD.unreadOne,
      unread: false,
      updatedAt: 500,
    },
    {
      domUnread: false,
      id: 'codex-plus',
      modifiedAt: 90,
      name: 'Codex Plus',
      status: {type: 'active', activeFlags: []},
      threadId: TABLE_THREAD.codexPlus,
      unread: false,
      updatedAt: 90,
    },
  ]);
  await cdp.evaluate(RUNTIME);
  const expected = ['codex-plus', 'unread-only', 'idle'];
  await waitForOrderedTable(cdp, expected);
  const status = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status()',
  );
  const unread = status.surfaces.table.projects.find(
    project => project.label === 'Unread Only',
  );
  assert.equal(unread.priority, 2);
  assert.equal(unread.unread, true);
});

test('explicit unread outranks a stale rendered read row', async t => {
  const cdp = await launchRuntime(t);
  await installTableFixture(cdp, [
    {
      domUnread: false,
      id: 'idle',
      modifiedAt: 900,
      name: 'Idle',
      status: {type: 'idle'},
      threadId: TABLE_THREAD.idle,
      unread: false,
    },
    {
      domUnread: false,
      id: 'incoming',
      modifiedAt: 500,
      name: 'Incoming',
      status: {type: 'idle'},
      threadId: TABLE_THREAD.unreadOne,
      unread: false,
    },
    {
      domUnread: false,
      id: 'codex-plus',
      modifiedAt: 90,
      name: 'Codex Plus',
      status: {type: 'active', activeFlags: []},
      threadId: TABLE_THREAD.codexPlus,
      unread: false,
    },
  ]);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-test-project="incoming"] [data-expanded-content]'
    ).hidden = false;
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitForOrderedTable(cdp, ['codex-plus', 'idle', 'incoming']);
  await cdp.evaluate(`(() => {
    window.dispatchEvent(new MessageEvent('message', {data: {
      type: 'mcp-notification',
      hostId: 'local',
      method: 'thread/readState/changed',
      params: {
        threadId: '${TABLE_THREAD.unreadOne}',
        readState: {
          firstUnread: {type: 'threadStart'},
          revision: '2',
        },
      },
    }}));
    return true;
  })()`);
  await waitForOrderedTable(cdp, ['codex-plus', 'incoming', 'idle']);
  const queriesBeforeRefresh = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status().threadStatus.queries',
  );
  await cdp.evaluate(`(() => {
    const row = document.querySelector(
      '[data-test-project="idle"] [data-project-row]'
    );
    row.__reactFiber$test.memoizedProps.row.group.threadKeys.push(
      'local:00000000-0000-4000-8000-000000000099'
    );
    row.classList.add('additional-task-mounted');
    return true;
  })()`);
  await waitFor(async () => {
    const state = await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    );
    return state.threadStatus.queries > queriesBeforeRefresh &&
      !state.threadStatus.pending;
  });
  await wait(300);
  const refreshedStatus = await cdp.evaluate(
    'globalThis.__codexPlusProjectOrder.status()',
  );
  const incoming = refreshedStatus.surfaces.table.projects.find(
    project => project.label === 'Incoming',
  );
  assert.equal(incoming.priority, 2);
  assert.equal(incoming.unread, true);
  assert.deepEqual(
    await cdp.evaluate(tableProjectOrderExpression()),
    ['codex-plus', 'incoming', 'idle'],
    'a later empty catalog snapshot cannot undo the explicit unread',
  );
});

test('explicit read outranks a stale rendered unread row', async t => {
  const cdp = await launchRuntime(t);
  await installTableFixture(cdp, [
    {
      domUnread: false,
      id: 'idle',
      modifiedAt: 900,
      name: 'Idle',
      status: {type: 'idle'},
      threadId: TABLE_THREAD.idle,
      unread: false,
    },
    {
      domUnread: true,
      id: 'unread-only',
      modifiedAt: 500,
      name: 'Unread Only',
      status: {type: 'idle'},
      threadId: TABLE_THREAD.unreadOne,
      unread: false,
    },
    {
      domUnread: false,
      id: 'codex-plus',
      modifiedAt: 90,
      name: 'Codex Plus',
      status: {type: 'active', activeFlags: []},
      threadId: TABLE_THREAD.codexPlus,
      unread: false,
    },
  ]);
  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-test-project="unread-only"] [data-expanded-content]'
    ).hidden = false;
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitForOrderedTable(cdp, ['codex-plus', 'unread-only', 'idle']);
  await cdp.evaluate(`(() => {
    window.dispatchEvent(new MessageEvent('message', {data: {
      type: 'mcp-notification',
      hostId: 'local',
      method: 'thread/readState/changed',
      params: {
        threadId: '${TABLE_THREAD.unreadOne}',
        readState: {firstUnread: null, revision: '3'},
      },
    }}));
    return true;
  })()`);
  await waitForOrderedTable(cdp, ['codex-plus', 'idle', 'unread-only']);
});

test('new rows, React-style rerenders, and dispose preserve node identity', async t => {
  const cdp = await launchRuntime(t);
  await installTableFixture(cdp);
  await cdp.evaluate(RUNTIME);
  const initial = [
    'attention',
    'smart-shadow',
    'codex-plus',
    'unread-only-1',
    'unread-only-2',
    'idle',
  ];
  await waitForOrderedTable(cdp, initial);

  const newDefinition = {
    id: 'new-active',
    modifiedAt: 50,
    name: 'New Active',
    status: {type: 'active', activeFlags: []},
    threadId: TABLE_THREAD.newActive,
    unread: false,
    updatedAt: 50,
  };
  await cdp.evaluate(`(() => {
    const definition = ${JSON.stringify(newDefinition)};
    globalThis.__tableStatusById[definition.threadId] = definition.status;
    globalThis.__tableUnreadById[definition.threadId] = false;
    globalThis.__tableUpdatedById[definition.threadId] = definition.updatedAt;
    globalThis.__nativeTableOrder.push(definition.id);
    document.querySelector('[data-projects-rows]').append(
      globalThis.__makeTableRow(definition)
    );
    return true;
  })()`);
  const withNewRow = [
    'attention',
    'smart-shadow',
    'codex-plus',
    'new-active',
    'unread-only-1',
    'unread-only-2',
    'idle',
  ];
  await waitForOrderedTable(cdp, withNewRow);
  assert.deepEqual(
    await cdp.evaluate(visualTableOrderExpression()),
    withNewRow,
  );
  const queries = await cdp.evaluate('globalThis.__tableQueries');
  assert.ok(
    queries.some(query => query.ids.includes(TABLE_THREAD.newActive)),
    'a new thread identity is queried before it is classified',
  );

  await cdp.evaluate(`(() => {
    const root = document.querySelector('[data-projects-rows]');
    const wrappers = new Map(
      [...root.querySelectorAll('[data-project-row-wrapper]')].map(
        wrapper => [wrapper.dataset.testProject, wrapper],
      ),
    );
    const nativeOrder = [...globalThis.__nativeTableOrder].reverse();
    for (const id of nativeOrder) {
      const wrapper = wrappers.get(id);
      wrapper.querySelector('[data-project-name]').textContent =
        'Revision ' + id;
      root.append(wrapper);
    }
    return true;
  })()`);
  await waitForOrderedTable(cdp, withNewRow);
  const rerendered = await cdp.evaluate(`(() => {
    const wrappers = [...document.querySelectorAll(
      '[data-projects-rows] [data-project-row-wrapper]'
    )];
    return wrappers.map(wrapper => ({
      id: wrapper.dataset.testProject,
      name: wrapper.querySelector('[data-project-name]').textContent,
      unique: wrapper.querySelectorAll('[data-project-row]').length,
    }));
  })()`);
  assert.equal(rerendered.length, withNewRow.length);
  for (const row of rerendered) {
    assert.equal(row.name, 'Revision ' + row.id);
    assert.equal(row.unique, 1);
  }

  const disposed = await cdp.evaluate(`(() => {
    globalThis.__codexPlusProjectOrder.dispose();
    return {
      marked: document.querySelectorAll(
        '[data-codex-plus-project-order]'
      ).length,
      order: [...document.querySelectorAll(
        '[data-projects-rows] [data-project-row-wrapper]'
      )].map(wrapper => wrapper.dataset.testProject),
      runtime: Boolean(globalThis.__codexPlusProjectOrder),
    };
  })()`);
  assert.equal(disposed.runtime, false);
  assert.equal(disposed.marked, 0);
  assert.deepEqual(disposed.order, [
    'unread-only-2',
    'idle',
    'unread-only-1',
    'codex-plus',
    'smart-shadow',
    'attention',
    'new-active',
  ]);
});

test('three Working child tasks identify a header without its own badge', async t => {
  const cdp = await launchRuntime(t);
  const activeThreads = [
    '00000000-0000-4000-8000-000000000021',
    '00000000-0000-4000-8000-000000000023',
    '00000000-0000-4000-8000-000000000024',
  ];
  const unreadThread = '00000000-0000-4000-8000-000000000022';
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(
      section('Projects', [
        project('unread-only', UNREAD),
        project('codex-plus'),
      ]),
    )};
    const groups = {
      'codex-plus': {
        label: 'codex-plus',
        projectId: 'project:codex-plus',
        threadKeys: ${JSON.stringify(
          activeThreads.map(id => `local:${id}`),
        )},
      },
      'unread-only': {
        label: 'unread-only',
        projectId: 'project:unread-only',
        threadKeys: ['local:${unreadThread}'],
      },
    };
    for (const header of document.querySelectorAll(
      '[data-app-action-sidebar-project-label]'
    )) {
      const label = header.getAttribute(
        'data-app-action-sidebar-project-label'
      );
      header.__reactFiber$test = {
        memoizedProps: {group: groups[label]},
        return: null,
      };
      header.setAttribute('aria-expanded', 'false');
    }
    const codexHeader = document.querySelector(
      '[data-app-action-sidebar-project-label="codex-plus"]'
    );
    const childRows = document.createElement('div');
    childRows.dataset.testChildRows = '';
    childRows.innerHTML = Array.from({length: 3}, () =>
      '<div data-test-child-task><span role="status" aria-label="Working">' +
      '<span data-loading-indicator></span></span></div>'
    ).join('');
    codexHeader.parentElement.append(childRows);
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {catalogEntries: [], workspaceRootOptions: {labels: {}}};
      },
      async sendMessageFromView(message) {
        const request = message.request;
        const ids = request.params?.includedThreadIds ?? [];
        const activeThreads = ${JSON.stringify(activeThreads)};
        const response = {
          id: request.id,
          result: {
            data: ids.map(id => ({
              id,
              recencyAt: activeThreads.includes(id) ? 10 : 20,
              status: activeThreads.includes(id)
                ? {activeFlags: [], type: 'active'}
                : {type: 'idle'},
              updatedAt: activeThreads.includes(id) ? 10 : 20,
            })),
            readStates: Object.fromEntries(ids.map(id => [
              id,
              {
                firstUnread: id === '${unreadThread}'
                  ? {type: 'threadStart'}
                  : null,
                revision: '1',
              },
            ])),
          },
        };
        queueMicrotask(() => window.dispatchEvent(new MessageEvent(
          'message',
          {data: {hostId: 'local', message: response, type: 'mcp-response'}},
        )));
        return undefined;
      },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    );
    if (!status.threadStatus.ready || status.phase !== 'active') return false;
    return JSON.stringify(
      await cdp.evaluate(visibleOrderExpression('Projects')),
    ) === JSON.stringify(['codex-plus', 'unread-only']);
  });
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    ['codex-plus', 'unread-only'],
    'the selected thread status wins even when the header has no badge',
  );
  assert.equal(
    await cdp.evaluate(`document.querySelector(
      '[data-app-action-sidebar-project-label="codex-plus"]'
    ).querySelectorAll('[role="status"]').length`),
    0,
    'the project header itself has no Working marker',
  );
  assert.equal(
    await cdp.evaluate(
      'document.querySelectorAll("[data-test-child-task] [role=status]").length',
    ),
    3,
    'all three expanded child tasks expose Working',
  );
  assert.deepEqual(
    (await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    )).details.find(project => project.label === 'codex-plus').status,
    ['active'],
  );
});

test('a failed status request retries after the next external change', async t => {
  const cdp = await launchRuntime(t);
  const activeThread = '00000000-0000-4000-8000-000000000031';
  const unreadThread = '00000000-0000-4000-8000-000000000032';
  await cdp.evaluate(`(() => {
    document.body.innerHTML = ${JSON.stringify(
      section('Projects', [
        project('unread-only', UNREAD),
        project('codex-plus'),
      ]),
    )};
    const groups = {
      'codex-plus': {
        label: 'codex-plus',
        projectId: 'project:codex-plus',
        threadKeys: ['local:${activeThread}'],
      },
      'unread-only': {
        label: 'unread-only',
        projectId: 'project:unread-only',
        threadKeys: ['local:${unreadThread}'],
      },
    };
    for (const header of document.querySelectorAll(
      '[data-app-action-sidebar-project-label]'
    )) {
      const label = header.getAttribute(
        'data-app-action-sidebar-project-label'
      );
      header.__reactFiber$test = {
        memoizedProps: {group: groups[label]},
        return: null,
      };
    }
    globalThis.__retryQueryCount = 0;
    globalThis.electronBridge = {
      async getInitialSidebarBootstrap() {
        return {catalogEntries: [], workspaceRootOptions: {labels: {}}};
      },
      async sendMessageFromView(message) {
        const request = message.request;
        globalThis.__retryQueryCount += 1;
        const ids = request.params?.includedThreadIds ?? [];
        const response = globalThis.__retryQueryCount === 1
          ? {
              id: request.id,
              error: {
                code: -32603,
                message: 'temporary status failure',
              },
            }
          : {
              id: request.id,
              result: {
                data: ids.map(id => ({
                  id,
                  recencyAt: id === '${activeThread}' ? 10 : 20,
                  status: id === '${activeThread}'
                    ? {activeFlags: [], type: 'active'}
                    : {type: 'idle'},
                  updatedAt: id === '${activeThread}' ? 10 : 20,
                })),
                readStates: Object.fromEntries(ids.map(id => [
                  id,
                  {
                    firstUnread: id === '${unreadThread}'
                      ? {type: 'threadStart'}
                      : null,
                    revision: '1',
                  },
                ])),
              },
            };
        queueMicrotask(() => window.dispatchEvent(new MessageEvent(
          'message',
          {data: {hostId: 'local', message: response, type: 'mcp-response'}},
        )));
        return undefined;
      },
    };
    return true;
  })()`);
  await cdp.evaluate(RUNTIME);
  await waitFor(async () => {
    const status = await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    );
    return !status.threadStatus.pending &&
      status.threadStatus.error.includes('temporary status failure');
  });
  assert.deepEqual(
    await cdp.evaluate(visibleOrderExpression('Projects')),
    ['unread-only', 'codex-plus'],
    'without a second status result, only the DOM unread state is available',
  );

  await cdp.evaluate(`(() => {
    document.querySelector(
      '[data-app-action-sidebar-project-label="codex-plus"]'
    ).classList.add('retry-status');
    return true;
  })()`);
  await waitFor(async () => {
    const status = await cdp.evaluate(
      'globalThis.__codexPlusProjectOrder.status()',
    );
    return status.threadStatus.ready &&
      status.threadStatus.error === '' &&
      JSON.stringify(
        await cdp.evaluate(visibleOrderExpression('Projects')),
      ) === JSON.stringify(['codex-plus', 'unread-only']);
  });
  assert.ok(
    (await cdp.evaluate('globalThis.__retryQueryCount')) >= 2,
    'the next external change retries the failed status request',
  );
});
