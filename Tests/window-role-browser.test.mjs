import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BUNDLE = readFileSync(
  path.join(root, 'skill/runtime/codex-plus.bundle.js'),
  'utf8',
);
const FIXTURE = `<!doctype html><meta charset=utf-8><body>
<section data-app-action-sidebar-section
  data-app-action-sidebar-section-heading="Projects"
  data-app-action-sidebar-section-collapsed="false">
  <button data-app-action-sidebar-section-toggle aria-expanded="true">Projects</button>
  <div role="list">
    <div data-sidebar-project-container-id="project:demo">
      <div data-app-action-sidebar-project-row
        data-app-action-sidebar-project-id="demo" aria-expanded="true">demo</div>
      <div role="list" data-app-action-sidebar-project-list-id="demo">child</div>
    </div>
  </div>
</section>
<pre id="result"></pre>
<script>localStorage.clear(); window.policy = {
  subject:'test', projectId:'demo', generation:'1', roleId:'supervisor-specialist',
  windowBindingId:'browser-role', paused:false, bindings:[],
  threadIds:['00000000-0000-0000-0000-000000000001'],
  grants:['thread.list','thread.read','message.enqueue','message.result'].map(t=>'codex-use/'+t)
};
window.__smartShadowCodexUseAuthority=Object.freeze({current:()=>window.policy});
window.__smartShadowCodexWindowRole =
  {schemaVersion:1,roleId:"secretary-office",windowBindingId:"browser-role"};</script>
<script>${BUNDLE}</script>
<script>
window.__samples = [];
const section = document.querySelector('[data-app-action-sidebar-section]');
const button = document.querySelector('[data-app-action-sidebar-section-toggle]');
const child = document.querySelector('[data-app-action-sidebar-project-list-id]');
window.__sample = () => window.__samples.push([
  button.getAttribute('aria-expanded'), child.offsetHeight,
  window.__codexPlusRoleSectionStatus().guardGeneration,
]);
window.__hide = () => {
  section.style.display = 'none';
  section.setAttribute('aria-hidden', 'true');
};
window.__show = () => {
  section.style.display = '';
  section.setAttribute('aria-hidden', 'false');
};
window.__collapseChild = () => document
  .querySelector('[data-app-action-sidebar-project-row]').click();
window.__result = () => JSON.stringify(window.__samples);
</script>
</body>`;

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

async function launch(t, fixture = FIXTURE) {
  assert.equal(existsSync(CHROME), true, `Chrome missing: ${CHROME}`);
  const server = http.createServer((_, response) => {
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    response.end(fixture);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = mkdtempSync(path.join(os.tmpdir(), 'codex-plus-role-browser-'));
  const chrome = spawn(CHROME, [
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
  ], {stdio: ['ignore', 'ignore', 'ignore']});
  t.after(async () => {
    chrome.kill('SIGKILL');
    await new Promise(resolve => {
      if (chrome.exitCode !== null) resolve();
      else chrome.once('exit', resolve);
    });
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    rmSync(profile, {recursive: true, force: true});
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const port = await waitFor(() => existsSync(portFile)
    ? Number(readFileSync(portFile, 'utf8').split('\n')[0])
    : null);
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await response.json();
    return targets.find(value => value.type === 'page' && value.url === url);
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    request.resolve(message.result);
  });
  const evaluate = expression => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => reject(new Error(`CDP timeout: ${id}`)), 10_000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: {expression, awaitPromise: true, returnByValue: true},
    }));
  });
  await waitFor(async () => (await evaluate(
    'Boolean(window.__codexPlusRoleSectionStatus)',
  ))?.result?.value === true);
  return {
    eval: async expression => {
      const result = await evaluate(expression);
      if (result.exceptionDetails) {
        throw new Error(JSON.stringify(result.exceptionDetails));
      }
      return result.result?.value;
    },
  };
}

test('browser bundle keeps hidden subsections stable while sampling read-only', async t => {
  const page = await launch(t);
  await page.eval(`(() => {
    window.__collapseChild();
    window.__hide();
  })()`);
  await page.eval('window.__sample()');
  await wait(80);
  await page.eval('window.__sample()');
  await wait(80);
  await page.eval('window.__sample()');
  await wait(80);
  await page.eval('window.__sample()');
  const hiddenSamples = await page.eval('JSON.parse(window.__result())');
  assert.deepEqual(hiddenSamples.map(sample => sample[2]), [0, 0, 0, 0]);
  assert.deepEqual(hiddenSamples.map(sample => sample[1]), [0, 0, 0, 0]);

  await page.eval(`(() => {
    window.__show();
    window.__sample();
  })()`);
  await wait(80);
  const allSamples = await page.eval('JSON.parse(window.__result())');
  const shownSamples = allSamples.slice(4);
  assert.equal(shownSamples.length, 1);
  assert.deepEqual(shownSamples.map(sample => sample[1]), [0]);
  assert.deepEqual(shownSamples.map(sample => sample[2]), [0]);
});

test('Codex Use queues only on the authorized page and reconciles without replay', async t => {
  const page = await launch(t, FIXTURE.replace('secretary-office', 'supervisor-specialist'));
  const setup = await page.eval(`(() => {
    const id = '00000000-0000-0000-0000-000000000001';
    const tools = ['thread.list','thread.read','message.enqueue','message.result'];
    const context = {
      subject: 'test', paused: false, windowBindingId: 'browser-role',
      threadIds: [id], grants: tools.map(name => 'codex-use/' + name),
    };
    const main = document.createElement('main');
    main.dataset.appShellFocusArea = 'main';
    main.innerHTML = '<div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-id="' + id + '">test</div>' +
      '<div data-codex-composer-root><div data-above-composer-conversation-id="' + id + '"></div>' +
      '<div role="textbox" contenteditable="true" data-codex-composer></div>' +
      '<button aria-label="Queue message">Queue</button></div>';
    document.body.append(main);
    const editor = main.querySelector('[role=textbox]');
    const button = main.querySelector('button');
    const bubble = document.createElement('div');
    window.clicks = 0;
    button.onclick = () => {
      window.clicks++;
      bubble.textContent = editor.innerText;
      editor.textContent = '';
      bubble.setAttribute('role','group');
      bubble.setAttribute('aria-label','Preview queued message 1');
      main.append(bubble);
    };
    const call = (tool, args, patch = {}, requestId = 'test-1') =>
      window.__codexUse.call({...context, ...patch},
        {module:'codex-use', tool, arguments:args, requestId});
    Object.assign(window, {call, ctx:context, fixtureId:id, editor, button, bubble,
      enqueue: (patch, message = 'synthetic', requestId) =>
        call('message.enqueue',{threadId:id,message},patch,requestId),
      receipt: () => call('message.result',{threadId:id,enqueueId:'test-1'})});
    return window.__codexUse.discover(context).map(item => item.tool);
  })()`);
  assert.deepEqual(setup, ['thread.list','thread.read','message.enqueue','message.result']);
  const state = async expr => (await page.eval(expr)).state;
  assert.deepEqual((await page.eval("call('thread.list',{})")).threadIds,
    ['00000000-0000-0000-0000-000000000001']);
  assert.equal(await state("call('thread.read',{threadId:fixtureId})"), 'ok');
  assert.equal(await state("call('eval',{})"), 'invalid');
  assert.equal(await state("call('thread.list',{subject:'fake'})"), 'invalid');
  for (const patch of ['{paused:true}', '{paused:null}', '{grants:[]}',
    '{windowBindingId:"other"}', '{threadIds:[]}']) {
    assert.equal(await state('enqueue(' + patch + ')'), 'denied');
  }
  assert.equal(await state(`(editor.textContent='draft',enqueue())`), 'draft');
  assert.equal(await page.eval('editor.textContent'), 'draft');
  await page.eval(`editor.textContent='';window.button.setAttribute('aria-label','Send')`);
  assert.equal(await state('enqueue()'), 'queue_unavailable');
  await page.eval(`window.button.setAttribute('aria-label','Queue message');
    window.markerNode = document.querySelector('[data-above-composer-conversation-id]');
    markerNode.dataset.aboveComposerConversationId='other:'+fixtureId`);
  assert.equal(await state('enqueue()'), 'target_mismatch');
  await page.eval('markerNode.dataset.aboveComposerConversationId=fixtureId');
  await page.eval("editor.insertAdjacentHTML('beforebegin','<span data-attachment-id=sample></span>')");
  assert.equal(await state('enqueue()'), 'draft');
  await page.eval("document.querySelector('[data-attachment-id]').remove()");
  assert.equal(await page.eval('clicks'), 0);
  const revoked = await page.eval(`(async()=>{
    let pending;
    await navigator.locks.request('codex-plus.supervisor-relay.delivery.v1',async()=>{
      pending=enqueue({},'synthetic','revoked');
      policy.generation='2';
    });
    return [(await pending).state, clicks, editor.textContent];
  })()`);
  assert.deepEqual(revoked,['denied',0,'']);
  await page.eval("editor.addEventListener('input',()=>policy.paused=true,{once:true})");
  assert.equal(await state("enqueue({},'synthetic','paused')"), 'denied');
  assert.deepEqual(await page.eval('[clicks,editor.textContent]'), [0,'']);
  await page.eval('policy.paused=false');
  const pair = await page.eval('Promise.all([enqueue(),enqueue()])');
  assert.deepEqual(pair.map(r => r.state), ['queued','queued']);
  assert.equal(await page.eval('clicks'), 1);
  assert.equal(await state("enqueue({},'changed')"), 'conflict');
  await page.eval(`window.oldGateway=__codexUse;` + BUNDLE);
  assert.equal(await page.eval('oldGateway.discover(ctx).length'), 0);
  assert.equal(await state('enqueue()'), 'queued');
  await page.eval("window.original=bubble.textContent;bubble.textContent+=' '");
  assert.equal(await state("receipt()"), 'unknown');
  assert.equal(await state("enqueue()"), 'unknown');
  assert.equal(await page.eval('clicks'), 1);
  await page.eval(`bubble.textContent=original;
    window.turn=document.createElement('div');
    turn.dataset.contentSearchTurnKey='turn1';
    bubble.replaceWith(turn);
    bubble.removeAttribute('role');
    bubble.dataset.userMessageBubble='';
    turn.append(bubble)`);
  assert.deepEqual(await page.eval('receipt()'), {state:'unknown'});
  await page.eval(`const entry=Object.keys(localStorage).filter(k=>k.startsWith('codex-use.receipt.'))
    .map(k=>JSON.parse(localStorage[k])).find(row=>original.includes(row.markerId));
    policy.bindings=[{...entry,enqueueId:'test-1',turnId:'turn1',responseId:'answer'}]`);
  assert.equal(await state('receipt()'), 'consumed');
  await page.eval(`turn.insertAdjacentHTML('beforeend',
    '<div data-response-update-item="answer" data-conversation-role="assistant">done</div>')`);
  assert.equal(await state('receipt()'), 'executing');
  await page.eval("turn.dataset.turnStatus='completed'");
  assert.deepEqual(await page.eval('receipt()'),
    {state:'completed', result:'done', truncated:false});
  for (const [change,restore] of [
    ["bubble.textContent+='x'",'bubble.textContent=original'],
    ["policy.bindings.push(policy.bindings[0])","policy.bindings.pop()"],
    ["policy.bindings[0].responseId='other'","policy.bindings[0].responseId='answer'"],
    ["turn.dataset.contentSearchTurnKey='other'","turn.dataset.contentSearchTurnKey='turn1'"],
    ["policy.projectId='other'","policy.projectId='demo'"],
    ["turn.after(turn.cloneNode(true))","turn.nextSibling.remove()"]
  ]) {
    await page.eval(change);
    assert.deepEqual(await page.eval('receipt()'), {state:'unknown'});
    await page.eval(restore);
  }
  await page.eval(`window.realRequest=navigator.locks.request.bind(navigator.locks);
    navigator.locks.request=async(...args)=>{
      const result=await realRequest(...args);
      policy.bindings=[];
      return result;
    }`);
  assert.deepEqual(await page.eval('receipt()'), {state:'unknown'});
  await page.eval(`navigator.locks.request=async(...args)=>{
      const result=await realRequest(...args);
      policy.paused=true;
      return result;
    };policy.bindings=[{...entry,enqueueId:'test-1',turnId:'turn1',responseId:'answer'}]`);
  assert.deepEqual(await page.eval('receipt()'), {state:'denied'});
  await page.eval('navigator.locks.request=realRequest;policy.paused=false;turn.remove()');
  assert.equal(await state('enqueue()'), 'unknown');
  assert.equal(await page.eval('clicks'), 1);
  await page.eval('window.button.onclick=()=>{window.clicks++;editor.textContent=""}');
  assert.equal(await state("enqueue({}, 'lost', 'lost-1')"), 'unknown');
  await page.eval(BUNDLE);
  assert.equal(await state("enqueue({}, 'lost', 'lost-1')"), 'unknown');
  assert.equal(await page.eval('clicks'), 2);
  await page.eval("window.policyReader=__smartShadowCodexUseAuthority;delete window.__smartShadowCodexUseAuthority");
  assert.deepEqual(await page.eval('__codexUse.discover(ctx)'), []);
  assert.equal(await state("enqueue({}, 'synthetic','missing-host')"), 'denied');
  assert.equal(await page.eval('clicks'), 2);
  await page.eval("window.__smartShadowCodexUseAuthority=policyReader;window.__smartShadowCodexWindowRole.roleId='secretary-office'");
  assert.equal(await state('enqueue()'), 'denied');
});
