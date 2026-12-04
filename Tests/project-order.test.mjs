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
      'unread-a',
      'unread-b',
      'working',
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
    (await cdp.evaluate(visibleOrderExpression('Projects')))[1] ===
      'idle-unknown',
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
    'unread-a',
    'unread-b',
    'working',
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
      'idle-unknown',
      'unread-b',
      'working',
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
    'unread-a',
    'unread-b',
    'working',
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
      'unread-a',
      'working',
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
    'unread-a',
    'unread-b',
    'working',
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
      'unread-b',
      'working',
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
    'unread-a',
    'unread-b',
    'working',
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
      'unread-b',
      'working',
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
    'unread-a',
    'unread-b',
    'working',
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
      'unread-b',
      'working',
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
    'unread-a',
    'unread-b',
    'working',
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
      'unread-b',
      'working',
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
    'unread-a',
    'unread-b',
    'working',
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
      'unread-b',
      'working',
      'idle-a',
      'unread-a',
      'idle-b',
      'idle-unknown',
    ]),
  );
});
