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
const STORE = readFileSync(path.join(root, 'skill/runtime/receipt-store.js'), 'utf8');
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
<script>${STORE}
window.records = async () => {
  const req = indexedDB.open('codex-use-receipts');
  const db = await new Promise(resolve => req.onsuccess = () => resolve(req.result));
  const all = db.transaction('receipts').objectStore('receipts').getAll();
  db.close();
  return new Promise(resolve => all.onsuccess = () => resolve(all.result.map(JSON.parse)));
};
</script>
<script>localStorage.clear(); window.policy = {
  subject:'test', projectId:'demo', generation:'1', documentEpoch:crypto.randomUUID(),
  messagesEnabled:true, targetRole:'manager',
  managerThreadId:'00000000-0000-0000-0000-000000000001', roleId:'supervisor-specialist',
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
    rmSync(profile, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});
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
  const setup = await setupComposer(page);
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
  const invalidTargets = await page.eval(`(async()=>{
    const other='00000000-0000-0000-0000-000000000002';
    const original=window.policy;
    const results=[];
    for (const patch of [
      {targetRole:'specialist'}, {targetRole:undefined},
      {managerThreadId:undefined}, {managerThreadId:other},
      {threadIds:[fixtureId,other]}, {threadIds:[fixtureId,fixtureId]}
    ]) {
      window.policy={...original,...patch};
      const tools=__codexUse.discover(ctx).map(t=>t.tool);
      const result=await enqueue({targetRole:'manager',managerThreadId:fixtureId});
      results.push([tools,result,await receipt(),clicks,editor.textContent]);
    }
    window.policy=original;
    return results;
  })()`);
  for (const result of invalidTargets) {
    assert.deepEqual(result,[['thread.list','thread.read'],{state:'denied'},{state:'denied'},0,'']);
  }
  await page.eval("editor.addEventListener('input',()=>policy.targetRole='specialist',{once:true})");
  assert.equal(await state("enqueue({},'synthetic','changed-manager')"),'denied');
  assert.deepEqual(await page.eval('[clicks,editor.textContent]'),[0,'']);
  await page.eval("policy.targetRole='manager'");
  const revoked = await page.eval(`(async()=>{
    let pending;
    await navigator.locks.request('codex-plus.supervisor-relay.delivery.v1',async()=>{
      pending=enqueue({},'synthetic','revoked');
      policy.generation='2';
    });
    return [(await pending).state, clicks, editor.textContent];
  })()`);
  assert.deepEqual(revoked,['denied',0,'']);
  assert.equal(await state("enqueue()"), 'denied');
  await page.eval("ctx.generation=policy.generation");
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
  await page.eval("records().then(rows => {window.stored=rows})");
  await page.eval(`window.entry=stored.find(row=>original.includes(row.markerId));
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
    ["turn.after(turn.cloneNode(true))","turn.nextSibling.remove()"]
  ]) {
    await page.eval(change);
    assert.deepEqual(await page.eval('receipt()'), {state:'unknown'});
    await page.eval(restore);
  }
  await page.eval("policy.targetRole='specialist'");
  assert.deepEqual(await page.eval('receipt()'), {state:'denied'});
  await page.eval("policy.targetRole='manager';policy.projectId='other'");
  assert.deepEqual(await page.eval('receipt()'), {state:'denied'});
  await page.eval("policy.projectId='demo'");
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
  await page.eval(`policy.paused=false;
    navigator.locks.request=async(...args)=>{
      const result=await realRequest(...args);
      policy.documentEpoch=crypto.randomUUID();
      return result;
    }`);
  assert.deepEqual(await page.eval('receipt()'), {state:'denied'});
  await page.eval('navigator.locks.request=realRequest;ctx.documentEpoch=policy.documentEpoch');
  assert.deepEqual(await page.eval('receipt()'), {state:'unknown'});
  await page.eval('turn.remove()');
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

test('same window reloaded with a new host epoch rejects stale callers', async t => {
  const page = await launch(t, FIXTURE.replace('secretary-office', 'supervisor-specialist'));
  const old = await page.eval('structuredClone(policy)');
  const oldJSON = JSON.stringify(old);
  const before = await page.eval('performance.timeOrigin');
  assert.equal(await page.eval('__codexUse.discover(policy).length'), 4);
  await page.eval('setTimeout(()=>location.reload(),20);true');
  await waitFor(async () => {
    try {
      return await page.eval('performance.timeOrigin !== '+before+' && !!globalThis.__codexUse');
    } catch { return false; }
  });
  const selected = await page.eval(`(() => {
    const old=${oldJSON};
    const id=policy.threadIds[0];
    const main=document.createElement('main');
    main.dataset.appShellFocusArea='main';
    main.innerHTML='<div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-id="'+id+'">sample</div>'+
      '<div data-codex-composer-root><div data-above-composer-conversation-id="'+id+'"></div>'+
      '<div role="textbox" contenteditable="true" data-codex-composer></div>'+
      '<button aria-label="Queue message">Queue</button></div>';
    document.body.append(main);
    window.count=0;
    main.querySelector('button').onclick=()=>count++;
    const editor=main.querySelector('[role=textbox]');
    const fresh=structuredClone(policy);
    const call=(scope,tool,args,requestId='epoch-test')=>
      __codexUse.call(scope,{module:'codex-use',tool,arguments:args,requestId});
    const send=(scope,key)=>call(scope,'message.enqueue',{threadId:id,message:'sample'},key);
    Object.assign(window,{old,fresh,call,send,editor});
    return [policy.windowBindingId===old.windowBindingId,policy.documentEpoch!==old.documentEpoch,
      __codexUse.discover(old).length,__codexUse.discover(fresh).length];
  })()`);
  assert.deepEqual(selected,[true,true,0,4]);
  for (const expr of [
    "send(old)","call(old,'message.result',{threadId:old.threadIds[0],enqueueId:'epoch-test'})",
    "call(old,'thread.list',{})","call(old,'thread.read',{threadId:old.threadIds[0]})",
    "send({...fresh,documentEpoch:undefined})"
  ]) assert.deepEqual(await page.eval(expr),{state:'denied'});
  assert.deepEqual(await page.eval("call(fresh,'thread.list',{})"), {state:'ok',threadIds:old.threadIds});
  await page.eval('policy.messagesEnabled=false');
  assert.deepEqual(await page.eval("__codexUse.discover(fresh).map(item=>item.tool)"),['thread.list','thread.read']);
  assert.deepEqual(await page.eval("send(fresh)"),{state:'denied'});
  await page.eval('policy.messagesEnabled=true');
  const revoked = await page.eval(`(async()=>{
    let pending;
    await navigator.locks.request('codex-plus.supervisor-relay.delivery.v1',async()=>{
      pending=send(fresh,'while-locked');
      policy.documentEpoch=crypto.randomUUID();
    });
    return await pending;
  })()`);
  assert.deepEqual(revoked,{state:'denied'});
  for (const event of ['focus','input']) {
    await page.eval(`fresh.documentEpoch=policy.documentEpoch;editor.blur();
      editor.addEventListener('${event}',()=>policy.documentEpoch=crypto.randomUUID(),{once:true})`);
    assert.deepEqual(await page.eval("send(fresh,'"+event+"')"),{state:'denied'});
    assert.deepEqual(await page.eval('[count,editor.textContent]'),[0,'']);
  }
  // The host invalidates the document after a possible click. The next
  // authorized call must reconcile the old operation, never submit it again.
  await page.eval(`fresh.documentEpoch=policy.documentEpoch;
    document.querySelector('[aria-label="Queue message"]').onclick=()=>{
      count++;
      editor.textContent='';
      policy.documentEpoch=crypto.randomUUID();
    }`);
  assert.deepEqual(await page.eval("send(fresh,'after-click')"),{state:'denied'});
  await page.eval('fresh.documentEpoch=policy.documentEpoch');
  assert.deepEqual(await page.eval("send(fresh,'after-click')"),{state:'unknown'});
  assert.equal(await page.eval('count'),1);
  await page.eval("fresh.documentEpoch=policy.documentEpoch;policy.grants=['codex-use/thread.read']");
  assert.deepEqual(await page.eval("__codexUse.discover(fresh).map(item=>item.tool)"),['thread.read']);
  assert.deepEqual(await page.eval("call(fresh,'thread.list',{})"),{state:'denied'});
  await page.eval("dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}))");
  assert.deepEqual(await page.eval('__codexUse.discover(fresh)'),[]);
});

test('revocation before returning discovery or thread data suppresses the entire reply', async t => {
  const fixture = FIXTURE.replace('secretary-office','supervisor-specialist')
    .replace('current:()=>window.policy','current:()=>--window.readsLeft===0 ? null : window.policy');
  const page = await launch(t,fixture);
  assert.deepEqual(await page.eval('readsLeft=5;__codexUse.discover(policy)'),[]);
  assert.deepEqual(await page.eval(`readsLeft=2;__codexUse.call(policy,{
    module:'codex-use',tool:'thread.list',arguments:{},requestId:'listing'
  })`),{state:'denied'});
});

test('bundle reports missing sidebar bootstrap without exposing identity or starting a writer',async t=>{
  const page=await launch(t,FIXTURE.replace('localStorage.clear();',
    'localStorage.clear();window.bridgeCalls=0;window.electronBridge={sendMessageFromView(){bridgeCalls++;}};'));
  const probe='__codexPlusSkill.status().projectPersistence';
  const status=await page.eval(probe);
  assert.deepEqual(status,{phase:'waiting',reason:'sidebar-bootstrap-unavailable',exhausted:false});
  assert.equal(await page.eval('typeof __codexPlusProjectPersistence'),'undefined');
  await page.eval('window.timerBefore=__codexPlusProjectPersistenceRetry;'+BUNDLE);
  assert.equal(await page.eval('timerBefore!==__codexPlusProjectPersistenceRetry'),true);
  assert.deepEqual(await page.eval(probe),status);
});

function managedFixture(){
  // Use the shipped bundle unmodified with a synthetic app URL in isolated Chrome.
  const fixture=FIXTURE.replace('<script>'+BUNDLE+'</script>',()=>`<script>
    window.rpcCalls=0;
    const claimed=new Set();
    window.__smartShadowCodexUseAuthority=Object.freeze({current:()=>window.policy,
      async claimEnqueue(entry){
        if(claimed.has(entry.enqueueId))return {state:'duplicate'};
        claimed.add(entry.enqueueId);
        window.lastClaim=entry;
        return {...entry,state:'claimed'};
      }
    });
    policy.messagesEnabled=false;
    policy.windowBindingId='test-supervisor-specialist';
    policy.documentEpoch='epoch-a';
    window.electronBridge={sendMessageFromView(){rpcCalls++;throw Error('unsupported');}};
    window.__smartShadowCodexWindowRole={
      schemaVersion:1,roleId:'supervisor-specialist',windowBindingId:'test-supervisor-specialist',
      targetId:'test-target',windowId:'test-window',documentEpoch:'epoch-a',bundleSHA256:'a'.repeat(64)
    };
    const proof=new Promise(resolve=>{window.finishRead=resolve;});
    window.__smartShadowManagedSidebar=Object.freeze({read:()=>proof});
    const managed=new Proxy({__smartShadowCodexWindowRole:window.__smartShadowCodexWindowRole},{
      get(_,key){
        if(key==='location')return new URL('app://-/index.html?smart-shadow.managed-codex-role=supervisor-specialist&smart-shadow.managed-codex-nonce=test');
        const value=window[key];
        return typeof value==='function'&&!value.prototype?value.bind(window):value;
      },
      set(_,key,value){window[key]=value;return true;},
      deleteProperty(_,key){return delete window[key];}
    });
    (function(globalThis){${BUNDLE}
    })(managed);
  </script>`);
  return fixture;
}

test('managed bundle waits for local sidebar proof without Electron requests or server lookup',async t=>{
  const fixture=managedFixture();
  const page=await launch(t,fixture);
  const probe='__codexPlusSkill.status().projectPersistence';
  assert.equal(await page.eval(probe+'.phase'),'initializing');
  await page.eval(`finishRead({documentEpoch:'epoch-a',globalStateEntries:[
    {key:'local-projects',value:{demo:{rootPaths:['/demo']}}},
    {key:'thread-project-assignments',value:{}},
    {key:'projectless-thread-ids',value:[]}
  ]})`);
  await waitFor(async()=>await page.eval(probe+'.phase')==='ready');
  const status=await page.eval(probe);
  assert.equal(status.baselineVerified,true);
  assert.equal(status.unresolved,0);
  assert.equal(status.serverMappingVerified,false);
  assert.deepEqual(await page.eval('__codexUse.discover(policy).map(item=>item.tool)'),
    ['thread.list','thread.read']);
  assert.deepEqual(await page.eval(`__codexUse.call(policy,{
    module:'codex-use',tool:'thread.list',arguments:{},requestId:'sample'
  })`),{state:'ok',threadIds:[]});
  assert.deepEqual(await page.eval('[rpcCalls,typeof __codexPlusAppServerAdapter,typeof __codexPlusPinProjectBoard]'),
    [0,'undefined','undefined']);
});

async function setupComposer(page){
  return page.eval(`(() => {
    const id = '00000000-0000-0000-0000-000000000001';
    const tools = ['thread.list','thread.read','message.enqueue','message.result'];
    const context = {
      subject: 'test', paused: false, windowBindingId: policy.windowBindingId,
      projectId: policy.projectId, generation: policy.generation, documentEpoch: policy.documentEpoch,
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
}

async function authorizedPage(t){
  const page=await launch(t,managedFixture());
  await page.eval(`finishRead({documentEpoch:'epoch-a',globalStateEntries:[
    {key:'local-projects',value:{local:{rootPaths:['/demo']}}},
    {key:'thread-project-assignments',value:{[policy.managerThreadId]:{projectKind:'local',projectId:'local'}}},
    {key:'projectless-thread-ids',value:[]}
  ]})`);
  await waitFor(async()=>await page.eval('__codexPlusSkill.status().projectPersistence.phase')==='ready');
  await setupComposer(page);
  await page.eval(`window.button.setAttribute('aria-label','Queue');
    policy.messagesEnabled=true;
    window.evidence={senderRole:'secretary',senderThreadId:'00000000-0000-0000-0000-000000000002',
      generation:policy.generation,documentEpoch:policy.documentEpoch,subject:policy.subject,
      windowBindingId:policy.windowBindingId,expiresAtMs:Date.now()+60000,
      registry:[{managerThreadId:fixtureId,projectId:'demo'}],
      server:[{threadId:fixtureId,projectId:'demo',localProjectId:'local'}]};true`);
  return page;
}

test('managed Queue requires two live attestations and correlates a single receipt',async t=>{
  const page=await authorizedPage(t);
  const state=expr=>page.eval('('+expr+').then(r=>r.state)');
  assert.equal(await state('enqueue({targetProof:evidence})'),'denied');
  await page.eval('window.oldGuard=__codexPlusProjectPersistence;window.__codexPlusProjectPersistence={canTarget:()=>true};true');
  assert.equal(await state('enqueue()'),'denied');
  await page.eval('window.__codexPlusProjectPersistence=oldGuard;true');
  for(const change of ['p.registry=[]','p.registry.push(p.registry[0])','p.registry[0].managerThreadId=p.senderThreadId',
    'p.server=[]','p.server.push(p.server[0])','p.server[0].localProjectId="demo"',
    'p.server[0].projectId="wrong"','p.server[0].threadId=p.senderThreadId','p.senderRole="manager"',
    'p.senderThreadId="local:"+fixtureId','p.documentEpoch="old"','p.expiresAtMs=1','p.generation="other"']){
    await page.eval(`{const p=structuredClone(evidence);${change};policy.targetProof=p;}true`);
    assert.equal(await page.eval('__codexUse.discover(ctx).length'),2,change);
    assert.equal(await state('enqueue()'),'denied',change);
  }
  await page.eval(`policy.targetProof=structuredClone(evidence);window.button.setAttribute('aria-label','Steer')`);
  assert.equal(await state('enqueue()'),'queue_unavailable');
  await page.eval(`window.button.setAttribute('aria-label','Queue');
    editor.addEventListener('input',()=>policy.targetProof.server=[],{once:true})`);
  assert.equal(await state("enqueue({},'synthetic','withdrawn')"),'denied');
  assert.deepEqual(await page.eval('[clicks,editor.textContent]'),[0,'']);
  await page.eval('policy.targetProof=structuredClone(evidence);true');
  assert.equal(await state('enqueue()'),'unknown');
  await page.eval("policy.bindings=[{...lastClaim,queueId:'q',state:'queued'}];true");
  assert.equal(await state('enqueue()'),'queued');
  assert.equal(await state('enqueue()'),'queued');
  await page.eval("records().then(rows => {window.stored=rows})");
  await page.eval(`window.turn=document.createElement('div');turn.dataset.contentSearchTurnKey='t';
    bubble.replaceWith(turn);bubble.removeAttribute('role');bubble.dataset.userMessageBubble='';turn.append(bubble);
    const record=stored.find(r=>bubble.textContent.includes(r.markerId));
    policy.bindings=[{...record,enqueueId:'test-1',turnId:'t',responseId:'a'}];true`);
  assert.equal(await state('receipt()'),'unknown');
  for(const phase of ['consumed','executing','completed']){
    await page.eval(`policy.bindings[0].state='${phase}'`);
    if(phase==='completed')await page.eval(`turn.insertAdjacentHTML('beforeend',
      '<div data-response-update-item="a" data-conversation-role="assistant">done</div>')`);
    assert.equal(await state('receipt()'),phase);
  }
  await page.eval("policy.bindings[0].responseId='wrong'");
  assert.deepEqual(await page.eval('receipt()'),{state:'unknown'});
  await page.eval('bubble.remove()');
  assert.equal(await state('enqueue()'),'unknown');
  await page.eval('localStorage.clear()');
  assert.equal(await state('enqueue()'),'unknown');
  await page.eval('policy.bindings=[];true');
  assert.equal(await state('enqueue()'),'unknown');
  assert.deepEqual(await page.eval('[clicks,rpcCalls]'),[1,0]);
});

test('running composer reveals Queue only after input and ignores unrelated unmapped rows',async t=>{
  const page=await authorizedPage(t);
  await page.eval(`policy.targetProof=evidence;
    window.inputs=0;window.stopClicks=0;
    window.button.setAttribute('aria-label','Stop');
    window.button.onclick=()=>stopClicks++;
    const rows=document.querySelector('[data-sidebar-project-container-id]');
    for(let i=2;i<=6;i++)rows.insertAdjacentHTML('beforeend',
      '<div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-id="00000000-0000-0000-0000-00000000000'+i+'">test</div>');
    editor.addEventListener('input',()=>{
      if(!editor.innerText.endsWith('synthetic'))return;
      if(++inputs>1)return;
      setTimeout(()=>{
        const q=document.createElement('button');q.setAttribute('aria-label','Queue');
        q.onclick=()=>{clicks++;bubble.textContent=editor.innerText;editor.textContent='';
          bubble.setAttribute('role','group');bubble.setAttribute('aria-label','Preview queued message 1');
          editor.parentElement.append(bubble);policy.bindings=[{...lastClaim,state:'queued',queueId:'queue1'}];};
        window.button.replaceWith(q);
      },80);
    });true`);
  assert.equal(await page.eval('__codexPlusSkill.status().projectPersistence.unresolved'),5);
  assert.equal(await page.eval('enqueue().then(x=>x.state)'),'queued');
  assert.equal(await page.eval('enqueue().then(x=>x.state)'),'queued');
  assert.deepEqual(await page.eval('[inputs>0,clicks,stopClicks,rpcCalls]'),[true,1,0,0]);
  await page.eval(`rows.insertAdjacentHTML('beforeend','<div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-id="'+fixtureId+'">conflict</div>')`);
  assert.equal(await page.eval('receipt().then(x=>x.state)'),'denied');
});

test('Stop never submits, failed staging cleans only owned text and cannot replay',async t=>{
  const page=await authorizedPage(t);
  const attempt=id=>page.eval("enqueue({},'sample','"+id+"').then(x=>x.state)");
  await page.eval(`policy.targetProof=evidence;
    window.inputs=0;window.button.setAttribute('aria-label','Stop');
    editor.textContent='draft';
    editor.addEventListener('input',()=>{if(editor.innerText.endsWith('sample'))inputs++});true`);
  assert.equal(await attempt('draft'),'draft');
  assert.deepEqual(await page.eval('[editor.textContent,typeof lastClaim]'),['draft','undefined']);
  await page.eval("editor.textContent='';window.button.remove()");
  assert.equal(await attempt('absent'),'queue_unavailable');
  await page.eval('editor.after(window.button)');
  assert.equal(await attempt('timeout'),'unknown');
  const staged=await page.eval('inputs');
  assert.ok(staged>0);
  assert.equal(await attempt('timeout'),'unknown');
  assert.deepEqual(await page.eval('[inputs,clicks,editor.textContent]'),[staged,0,'']);
  for(const [id,action] of [
    ['duplicate', "window.button.setAttribute('aria-label','Queue');window.button.after(window.button.cloneNode(true))"],
    ['send', "window.button.setAttribute('aria-label','Send message')"],
    ['steer', "window.button.setAttribute('aria-label','Steer')"],
    ['revoked', "window.button.setAttribute('aria-label','Queue');policy.paused=true"],
    ['edited', "editor.textContent='new user draft'"]
  ]){
    await page.eval(`window.button.setAttribute('aria-label','Stop');
      window.button.nextElementSibling?.remove();editor.addEventListener('input',()=>queueMicrotask(()=>{${action}}),{once:true});true`);
    assert.equal(await attempt(id),id==='revoked'?'denied':'unknown',id);
    assert.deepEqual(await page.eval('[clicks,editor.textContent]'),[0,id==='edited'?'new user draft':''],id);
    await page.eval('policy.paused=false');
  }
});

test('list-only project containers survive startup, reinjection and delayed row mount',async t=>{
  const fixture=managedFixture().replace('window.rpcCalls=0;',`
    window.rpcCalls=0;
    const saved={};
    for(let i=0;i<9;i++){
      saved['late'+i]=false;
      document.body.insertAdjacentHTML('beforeend','<div data-sidebar-project-container-id="project:late'+i+'"><div role="list" data-app-action-sidebar-project-list-id="late'+i+'">child</div></div>');
    }
    localStorage.setItem('codex-plus.window-role-sections.v1',JSON.stringify({'supervisor-specialist':{project:saved}}));
    window.errors=[];window.addEventListener('error',event=>errors.push(event.message));`);
  const page=await launch(t,fixture);
  await page.eval(`finishRead({documentEpoch:'epoch-a',globalStateEntries:[
    {key:'local-projects',value:{}},{key:'thread-project-assignments',value:{}},
    {key:'projectless-thread-ids',value:[]}]})`);
  const ready='__codexPlusSkill.status().projectPersistence?.phase==="ready"';
  await waitFor(()=>page.eval(ready));
  await page.eval('(function(globalThis){'+BUNDLE+'})(managed);true');
  await waitFor(()=>page.eval(ready));
  assert.deepEqual(await page.eval('[errors, rpcCalls,__codexPlusRoleSectionStatus().restoreDepth]'),[[],0,0]);
  await page.eval(`window.late=document.querySelector('[data-app-action-sidebar-project-list-id="late0"]');
    window.remount=()=>late.insertAdjacentHTML('beforebegin','<div data-app-action-sidebar-project-row data-app-action-sidebar-project-id="late0" aria-expanded="true">late</div>');
    remount()`);
  await waitFor(()=>page.eval('late.offsetHeight===0 && late.previousElementSibling.getAttribute("aria-expanded")==="false"'));
  await page.eval(`late.previousElementSibling.remove();late.style.display='';late.removeAttribute('aria-hidden');remount()`);
  await waitFor(()=>page.eval('late.offsetHeight===0 && late.previousElementSibling.getAttribute("aria-expanded")==="false"'));
  await page.eval('late.previousElementSibling.remove();remount()');
  await waitFor(()=>page.eval('late.offsetHeight===0 && late.previousElementSibling.getAttribute("aria-expanded")==="false"'));
  assert.deepEqual(await page.eval('[errors, rpcCalls,__codexPlusRoleSectionStatus().restoreDepth]'),[[],0,0]);
});

test('a failed DOM update releases the restoration guard for the next mutation',async t=>{
  const page=await launch(t);
  await page.eval(`window.faults=0;
    window.addEventListener('error',e=>{if(e.message.includes('synthetic failure')){faults++;e.preventDefault();}});
    const header=document.querySelector('[data-app-action-sidebar-project-row]');
    header.setAttribute('aria-expanded','false');
    const original=header.setAttribute;
    header.setAttribute=function(...args){
      this.setAttribute=original;throw Error('synthetic failure');
    };
    child.style.display='none';child.setAttribute('aria-hidden','true');true`);
  await waitFor(()=>page.eval('faults===1'));
  assert.equal(await page.eval('__codexPlusRoleSectionStatus().restoreDepth'),0);
  await page.eval('child.append(document.createTextNode("changed"))');
  await waitFor(()=>page.eval('child.offsetHeight>0'));
});

test('Departments cannot be expanded while Codex Plus role isolation leaves the native list hidden', async t => {
  const fixture = FIXTURE.replace('data-app-action-sidebar-section-heading="Projects"', 'data-app-action-sidebar-section-heading="Departments"')
    .replace('>Projects</button>', '>Departments</button>')
    .replace(`<div role="list">
    <div data-sidebar-project-container-id="project:demo">`, `<div aria-hidden="true" class="contents"><div class="min-h-0 min-w-0" style="display:none"><div class="overflow-hidden grid">
  <div role="list">
    <div data-sidebar-project-container-id="project:demo">`)
    .replace(`  </div>
</section>`, `  </div>
  </div></div></div></section>`)
    .replace(`window.__sample = () => window.__samples.push([`, `window.nativeWrapper = document.querySelector('[class="contents"][aria-hidden]');
window.nativeInner = window.nativeWrapper.querySelector('[class="min-h-0 min-w-0"]');
window.__sample = () => window.__samples.push([`);
  const page = await launch(t, fixture);
  await page.eval(`(() => {
    window.deptSection = document.querySelector('[data-app-action-sidebar-section]');
    window.deptToggle = document.querySelector('[data-app-action-sidebar-section-toggle]');
  })()`);
  const before = await page.eval(`JSON.stringify({
    collapsed: deptSection.getAttribute('data-app-action-sidebar-section-collapsed'),
    expanded: deptToggle.getAttribute('aria-expanded'),
    hidden: nativeWrapper.getAttribute('aria-hidden'),
    innerDisplay: nativeInner.style.display,
  })`);
  assert.equal(before, JSON.stringify({
    collapsed: 'true', expanded: 'false', hidden: 'true', innerDisplay: 'none',
  }));
  const clickResult = await page.eval(`(() => {
    const events = [];
    document.addEventListener('click', event => events.push(['before', event.eventPhase, deptSection.getAttribute('data-app-action-sidebar-section-collapsed')]), true);
    document.addEventListener('click', event => events.push(['after', event.eventPhase, deptSection.getAttribute('data-app-action-sidebar-section-collapsed')]));
    deptToggle.click();
    return JSON.stringify({events, collapsed: deptSection.getAttribute('data-app-action-sidebar-section-collapsed'), hidden: nativeWrapper.getAttribute('aria-hidden'), innerDisplay: nativeInner.style.display});
  })()`);
  console.log('CLICK_RESULT', clickResult);
  await waitFor(() => page.eval(`deptSection.getAttribute('data-app-action-sidebar-section-collapsed') === 'false'`));
  const after = await page.eval(`JSON.stringify({
    collapsed: deptSection.getAttribute('data-app-action-sidebar-section-collapsed'),
    expanded: deptToggle.getAttribute('aria-expanded'),
    hidden: nativeWrapper.getAttribute('aria-hidden'),
    innerDisplay: nativeInner.style.display,
    listHeight: child.offsetHeight,
  })`);
  assert.deepEqual(JSON.parse(after), {
    collapsed: 'false',
    expanded: 'true',
    hidden: 'false',
    innerDisplay: '',
    listHeight: 18,
  });
});

test('receipt migration preserves bytes, resumes cleanup and blocks replay on conflicts and loss', async t => {
  const page = await launch(t, FIXTURE.replace('secretary-office', 'supervisor-specialist'));
  await setupComposer(page);
  const states = await page.eval(`(async () => {
    const prefix = 'codex-use.receipt.v1.';
    const archive = 'smart-shadow.archive.codex-use-receipts.v1';
    const store = createReceiptStore();
    const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
      'SHA-256', new TextEncoder().encode(JSON.stringify(value))
    )), n => n.toString(16).padStart(2, '0')).join('');
    const key = prefix + await hash(['codex-use', policy.subject, 'test-1']);
    const other = prefix + 'a'.repeat(64);
    const raw = JSON.stringify({threadId: fixtureId, projectId: policy.projectId,
      markerId:'1'.repeat(64), digest:await hash([fixtureId,'synthetic']),
      scopeDigest:'2'.repeat(64)}, null, 1);
    const packed = JSON.stringify([[key,raw]]);
    localStorage[archive] = packed;
    localStorage[key] = raw + ' ';
    localStorage[other] = raw;
    localStorage.keep = 'safe';
    const result = [(await enqueue()).state, localStorage[archive] === packed];
    localStorage[key] = raw;
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = () => { throw Error('interrupted'); };
    result.push((await enqueue()).state, localStorage[archive] === packed);
    Storage.prototype.removeItem = remove;
    result.push((await enqueue()).state, await store.get(key) === raw,
      await store.get(other) === raw, await store.migrate(), localStorage.keep,
      Object.keys(localStorage).some(k => k.startsWith(prefix) || k === archive));
    localStorage[key] = raw + ' ';
    result.push((await enqueue()).state, localStorage[key] === raw + ' ');
    localStorage.removeItem(key);
    const byRequest = await store.lookup({subject:policy.subject,requestId:'test-1'});
    const byKey = await store.lookup(key);
    result.push(byRequest.state, byRequest.raw === raw, byKey.raw === raw);
    result.push((await enqueue({},'different')).state);
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function(){this.transaction.abort();};
    result.push((await enqueue({},'fresh','new-op')).state);
    IDBObjectStore.prototype.add = add;
    await new Promise(resolve => indexedDB.deleteDatabase('codex-use-receipts').onsuccess = resolve);
    result.push((await enqueue()).state, clicks, editor.textContent);
    return result;
  })()`);
  assert.deepEqual(states, ['unknown',true,'unknown',true,'unknown',true,true,0,'safe',false,
    'unknown',true,'recorded',true,true,'conflict','unknown','unknown',0,'']);
});
