import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import bootstrap from '../skill/runtime/supervisor-bootstrap.js';

const {
  CONTRACT_SCHEMA,
  extractContract,
  renderPrompt,
  createSupervisorBootstrap,
} = bootstrap;

const PROJECT_ID = '01a25fbc-7224-7a61-854a-3329cb46f0ee';
const SECOND_PROJECT_ID = '01a25fbc-7224-7a61-854a-3329cb46f0ef';
const THREAD_ID = '01a25fbc-7224-7a61-854a-3329cb46f0f0';
const SECOND_THREAD_ID = '01a25fbc-7224-7a61-854a-3329cb46f0f1';
const ROOT = '/Users/longbiao/Projects/demo-project';
const SECOND_ROOT = '/Users/longbiao/Projects/second-project';
const REPOSITORY = 'felixlark/demo-project';
const SOURCE = readFileSync(
  new URL('../skill/runtime/supervisor-bootstrap.js', import.meta.url),
  'utf8',
);

function contract(overrides = {}) {
  return {
    schema: CONTRACT_SCHEMA,
    scope: {existingProjects: 'baseline'},
    thread: {
      titleTemplate: '主管｜{{projectName}}',
      model: 'deepseek/deepseek-flash',
      modelProvider: 'openai',
      reasoningEffort: 'max',
      serviceTier: 'default',
    },
    heartbeat: {
      nameTemplate: '{{projectName}}｜主管心跳',
      rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=15;BYSECOND=0',
      status: 'ACTIVE',
    },
    promptLines: [
      '你是 {{projectName}} 项目组唯一主管。',
      '工作根 {{projectRoot}}；仓库 {{repository}}。',
      '制度版本 {{policyCommit}} / {{policyBlob}} / {{policyHash}}。',
      '先读取 Cabinet 当前 main 的 TEAM.md，再按职责办理。',
      '回复时请使用说人话技能，重新格式化。',
    ],
    ...overrides,
  };
}

function policy({
  value = contract(),
  commit = 'commit-1',
  blob = 'blob-1',
  contentHash = 'content-1',
  templateHash = 'template-1',
} = {}) {
  return {
    contract: value,
    commit,
    blob,
    contentHash,
    templateHash,
    sourceURL: `https://github.com/smart-shadow/Cabinet/commit/${commit}`,
    publicURL: 'https://github.com/smart-shadow/Cabinet/blob/main/TEAM.md',
  };
}

function policyMarkdown(value = contract()) {
  return [
    'before',
    '<!-- codex-plus-project-supervisor/v1:start -->',
    '```json',
    JSON.stringify(value, null, 2),
    '```',
    '<!-- codex-plus-project-supervisor/v1:end -->',
    'after',
  ].join('\n');
}

function storage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

function project(id, name, root, metadata = {}) {
  return {
    id,
    name,
    roots: [{path: root}],
    metadata,
  };
}

function toml(automation) {
  return [
    `id = ${JSON.stringify(automation.id)}`,
    `kind = ${JSON.stringify(automation.kind ?? 'heartbeat')}`,
    `name = ${JSON.stringify(automation.name)}`,
    `prompt = ${JSON.stringify(automation.prompt ?? '')}`,
    `status = ${JSON.stringify(automation.status ?? 'ACTIVE')}`,
    `rrule = ${JSON.stringify(automation.rrule)}`,
    `target_thread_id = ${JSON.stringify(automation.targetThreadId)}`,
  ].join('\n');
}

function fakeRuntime({
  projects,
  policyValue = policy(),
  failPolicy = false,
  existingThreads = [],
  existingAutomations = [],
  home = '/tmp/codex-plus-home',
} = {}) {
  const projectValues = new Map(
    projects.map(item => [item.id, structuredClone(item)]),
  );
  const threads = new Map(
    existingThreads.map(item => [item.id, structuredClone(item)]),
  );
  const automations = new Map(
    existingAutomations.map(item => [item.id, structuredClone(item)]),
  );
  const turns = new Map();
  const requests = [];
  let threadSequence = 0;
  let automationSequence = 0;
  const calls = {policy: 0};
  const behavior = {failPolicy};

  async function request(method, params = {}) {
    requests.push({method, params: structuredClone(params)});
    if (method === 'project/list') {
      return {data: [...projectValues.values()], nextCursor: null};
    }
    if (method === 'project/read') {
      return {project: projectValues.get(params.projectId)};
    }
    if (method === 'project/update') {
      const current = projectValues.get(params.projectId);
      current.metadata = structuredClone(params.metadata);
      return {project: current};
    }
    if (method === 'thread/list') {
      const values = [...threads.values()].filter(thread => {
        if (thread.archived === true) return false;
        if (params.projectId && thread.projectId !== params.projectId) {
          return false;
        }
        if (
          params.searchTerm &&
          !String(thread.name ?? '').includes(params.searchTerm)
        ) {
          return false;
        }
        return true;
      });
      return {data: values, nextCursor: null};
    }
    if (method === 'thread/start') {
      threadSequence += 1;
      const id = threadSequence === 1 ? THREAD_ID : SECOND_THREAD_ID;
      const thread = {
        id,
        name: '',
        cwd: params.cwd,
        projectId: null,
        model: params.model,
        reasoningEffort: 'max',
        gitInfo: {originUrl: `git@github.com:${REPOSITORY}.git`},
        threadSource: 'user',
        parentThreadId: null,
        agentPath: null,
      };
      threads.set(id, thread);
      return {thread};
    }
    if (method === 'thread/read') {
      return {thread: threads.get(params.threadId)};
    }
    if (method === 'thread/name/set') {
      threads.get(params.threadId).name = params.name;
      return {thread: threads.get(params.threadId)};
    }
    if (method === 'thread/metadata/update') {
      const thread = threads.get(params.threadId);
      thread.projectId = params.projectId;
      return {thread};
    }
    if (method === 'thread/settings/update') {
      const thread = threads.get(params.threadId);
      thread.model = params.model;
      thread.reasoningEffort = params.effort;
      thread.serviceTier = params.serviceTier;
      return {thread};
    }
    if (method === 'thread/turns/list') {
      return {data: turns.get(params.threadId) ?? [], nextCursor: null};
    }
    if (method === 'turn/start') {
      const turn = {
        id: `turn-${params.threadId}`,
        status: 'inProgress',
        items: [{
          type: 'userMessage',
          content: [{type: 'text', text: params.input[0].text}],
        }],
      };
      const values = turns.get(params.threadId) ?? [];
      values.push(turn);
      turns.set(params.threadId, values);
      return {turn};
    }
    if (method === 'fs/readDirectory') {
      return {
        entries: [...automations.values()].map(item => ({
          fileName: item.id,
          isDirectory: true,
          isFile: false,
        })),
      };
    }
    if (method === 'fs/readFile') {
      const id = params.path.split('/').slice(-2)[0];
      const automation = automations.get(id);
      return {
        dataBase64: Buffer.from(toml(automation)).toString('base64'),
      };
    }
    if (method === 'config/read') {
      return {
        layers: [{
          name: {type: 'user', file: `${home}/.codex/config.toml`},
        }],
      };
    }
    if (method === 'mcpServer/tool/call') {
      assert.equal(params.server, 'codex_app');
      assert.equal(params.tool, 'automation_update');
      const args = params.arguments;
      automationSequence += 1;
      const id = `auto-${automationSequence}`;
      automations.set(id, {
        id,
        kind: args.kind,
        name: args.name,
        prompt: args.prompt,
        status: args.status,
        rrule: args.rrule,
        targetThreadId: args.targetThreadId,
      });
      return {
        content: [{
          type: 'text',
          text: `<automation_id>${id}</automation_id>`,
        }],
      };
    }
    throw new Error(`unexpected request: ${method}`);
  }

  return {
    request,
    requests,
    projects: projectValues,
    threads,
    automations,
    calls,
    policyLoader: async () => {
      calls.policy += 1;
      if (behavior.failPolicy) throw new Error('policy-unavailable');
      return policyValue;
    },
    behavior,
    homeDirectory: async () => home,
  };
}

function guard(runtime) {
  return createSupervisorBootstrap({
    request: runtime.request,
    storage: storage(),
    locks: {
      async request(_name, _options, callback) {
        return callback();
      },
    },
    policyLoader: runtime.policyLoader,
    homeDirectory: runtime.homeDirectory,
    now: () => 1_800_000_000_000,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
}

test('policy contract is extracted from TEAM.md and rendered without a second template', () => {
  const parsed = extractContract(policyMarkdown());
  assert.equal(parsed.contract.schema, CONTRACT_SCHEMA);
  assert.match(parsed.contract.heartbeat.rrule, /^FREQ=DAILY/u);
  const rendered = renderPrompt(parsed.contract, {
    projectName: 'demo-project',
    projectRoot: ROOT,
    repository: REPOSITORY,
    policyCommit: 'commit-1',
    policyBlob: 'blob-1',
    policyHash: 'content-1',
    policySource: 'source',
    supervisorThreadID: THREAD_ID,
    heartbeatAutomationID: 'auto-1',
  });
  assert.match(rendered, /demo-project/u);
  assert.match(rendered, /commit-1/u);
});

test('runtime source does not embed the team title, heartbeat frequency or default model', () => {
  assert.equal(SOURCE.includes('FREQ=HOURLY'), false);
  assert.equal(SOURCE.includes('主管｜{{'), false);
  assert.equal(SOURCE.includes('deepseek/deepseek-flash'), false);
  assert.equal(SOURCE.includes('smart-shadow.project-supervisor-bootstrap/v1'),
    true);
});

test('unknown policy placeholders and malformed contracts fail closed', () => {
  const unknown = contract({
    promptLines: ['{{projectName}}', '{{unknownValue}}'],
  });
  assert.throws(
    () => extractContract(policyMarkdown(unknown)),
    /contract-prompt-unknown-placeholder/u,
  );
  const malformed = contract({
    heartbeat: {
      ...contract().heartbeat,
      rrule: 'DAILY',
    },
  });
  assert.throws(
    () => extractContract(policyMarkdown(malformed)),
    /contract-heartbeat-rrule-invalid/u,
  );
  assert.throws(
    () => extractContract(
      policyMarkdown() + '\n' + policyMarkdown(),
    ),
    /contract-marker-count-invalid/u,
  );
});

test('first scan baselines existing projects without creating anything', async () => {
  const runtime = fakeRuntime({
    projects: [project(PROJECT_ID, 'demo-project', ROOT)],
  });
  const service = guard(runtime);
  const result = await service.scan();
  assert.equal(result.baselineReady, true);
  assert.equal(result.provisioned, 0);
  assert.equal(runtime.calls.policy, 1);
  assert.equal(
    runtime.requests.some(item => item.method === 'thread/start'),
    false,
  );
});

test('new project creates one supervisor thread and one heartbeat from the contract', async () => {
  const runtime = fakeRuntime({
    projects: [project(PROJECT_ID, 'demo-project', ROOT)],
  });
  const service = guard(runtime);
  await service.scan();
  runtime.projects.set(
    SECOND_PROJECT_ID,
    project(SECOND_PROJECT_ID, 'second-project', SECOND_ROOT),
  );
  const result = await service.scan();
  assert.equal(result.provisioned, 1);
  assert.equal(runtime.threads.size, 1);
  assert.equal(runtime.automations.size, 1);
  const thread = [...runtime.threads.values()][0];
  assert.equal(thread.name, '主管｜second-project');
  assert.equal(thread.projectId, SECOND_PROJECT_ID);
  assert.equal(thread.model, 'deepseek/deepseek-flash');
  assert.equal(thread.reasoningEffort, 'max');
  const automation = [...runtime.automations.values()][0];
  assert.equal(automation.name, 'second-project｜主管心跳');
  assert.equal(
    automation.rrule,
    'FREQ=DAILY;BYHOUR=9;BYMINUTE=15;BYSECOND=0',
  );
  assert.equal(automation.status, 'ACTIVE');
  assert.equal(automation.targetThreadId, thread.id);
  const metadata = runtime.projects.get(SECOND_PROJECT_ID).metadata;
  assert.equal(metadata.codex_plus_supervisor_thread_id, thread.id);
  assert.equal(metadata.codex_plus_heartbeat_automation_id, automation.id);
  assert.equal(metadata.codex_plus_policy_commit, 'commit-1');
  assert.equal(metadata.codex_plus_policy_blob, 'blob-1');
  assert.equal(metadata.codex_plus_policy_sha256, 'content-1');
  assert.equal(metadata.codex_plus_bootstrap_result, 'ready');
  assert.equal(
    runtime.requests.filter(item => item.method === 'thread/start').length,
    1,
  );
  assert.equal(
    runtime.requests.filter(
      item => item.method === 'mcpServer/tool/call',
    ).length,
    1,
  );
  assert.equal(
    runtime.requests.filter(item => item.method === 'turn/start').length,
    1,
  );
});

test('repeated scans are idempotent and do not refetch a settled policy', async () => {
  const runtime = fakeRuntime({
    projects: [project(PROJECT_ID, 'demo-project', ROOT)],
  });
  const service = guard(runtime);
  await service.scan();
  runtime.projects.set(
    SECOND_PROJECT_ID,
    project(SECOND_PROJECT_ID, 'second-project', SECOND_ROOT),
  );
  await service.scan();
  const threadStarts = runtime.requests.filter(
    item => item.method === 'thread/start',
  ).length;
  const automationCreates = runtime.requests.filter(
    item => item.method === 'mcpServer/tool/call',
  ).length;
  const policyCalls = runtime.calls.policy;
  const result = await service.scan();
  assert.equal(result.pending, 0);
  assert.equal(
    runtime.requests.filter(item => item.method === 'thread/start').length,
    threadStarts,
  );
  assert.equal(
    runtime.requests.filter(
      item => item.method === 'mcpServer/tool/call',
    ).length,
    automationCreates,
  );
  assert.equal(runtime.calls.policy, policyCalls);
});

test('a policy failure leaves the new project pending without creating a thread', async () => {
  const runtime = fakeRuntime({
    projects: [project(PROJECT_ID, 'demo-project', ROOT)],
  });
  const service = guard(runtime);
  await service.scan();
  runtime.behavior.failPolicy = true;
  runtime.projects.set(
    SECOND_PROJECT_ID,
    project(SECOND_PROJECT_ID, 'second-project', SECOND_ROOT),
  );
  const result = await service.scan();
  assert.ok(result.lastError.includes('policy-unavailable'));
  assert.equal(result.pending, 1);
  assert.equal(runtime.threads.size, 0);
  assert.equal(runtime.automations.size, 0);
});

test('manual_hold true or unknown prevents automatic activation', async () => {
  const runtime = fakeRuntime({
    projects: [project(PROJECT_ID, 'demo-project', ROOT)],
  });
  const service = guard(runtime);
  await service.scan();
  runtime.projects.set(
    SECOND_PROJECT_ID,
    project(SECOND_PROJECT_ID, 'second-project', SECOND_ROOT, {
      codex_plus_manual_hold: 'true',
    }),
  );
  const result = await service.scan();
  assert.equal(result.pending, 0);
  assert.equal(runtime.threads.size, 0);
  assert.equal(runtime.automations.size, 0);
});

test('an existing exact supervisor thread is adopted instead of duplicated', async () => {
  const runtime = fakeRuntime({
    projects: [project(PROJECT_ID, 'demo-project', ROOT)],
    existingThreads: [{
      id: THREAD_ID,
      name: '主管｜second-project',
      cwd: SECOND_ROOT,
      projectId: null,
      model: 'deepseek/deepseek-flash',
      reasoningEffort: 'max',
      gitInfo: {originUrl: 'git@github.com:felixlark/second-project.git'},
      threadSource: 'user',
      parentThreadId: null,
      agentPath: null,
    }],
  });
  const service = guard(runtime);
  await service.scan();
  runtime.projects.set(
    SECOND_PROJECT_ID,
    project(SECOND_PROJECT_ID, 'second-project', SECOND_ROOT),
  );
  await service.scan();
  assert.equal(
    runtime.requests.filter(item => item.method === 'thread/start').length,
    0,
  );
  assert.equal(runtime.automations.size, 1);
});
