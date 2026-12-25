import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import projectPersistence from '../skill/runtime/project-persistence.js';

const {
  collectSidebarAssignments,
  createProjectPersistenceGuard,
  normalizeThreadID,
  planPersistence,
  resolveServerProject,
}=projectPersistence;

const CABINET_LOCAL='91a821ba-6784-4d3b-9259-7077b99fe4d1';
const CABINET_SERVER='01a1c392-021f-72f2-8d9b-eb0f948a1100';
const DEVELOPMENT_LOCAL='16795af5-4b7d-4714-a31e-1542dfdf5b03';
const DEVELOPMENT_SERVER='01a1c39b-4b1d-7e22-8445-108799619188';
const THREAD_A='01a25f28-2351-73a1-b30e-19b137364a4a';
const THREAD_B='01a25f34-af6b-7b72-a25e-3b1fbf654173';
const THREAD_C='01a25f3c-6823-72f1-98b4-0b8c44c1dba9';

function row(threadId,title='') {
  return {
    getAttribute(name) {
      if(name==='data-app-action-sidebar-thread-id')return `local:${threadId}`;
      if(name==='data-app-action-sidebar-thread-title')return title;
      return null;
    },
    closest(selector) {
      return selector==='[data-sidebar-project-container-id]'
        ? this.container
        : null;
    },
  };
}

function container(localProjectId,rows) {
  const value={
    rows,
    getAttribute(name) {
      return name==='data-sidebar-project-container-id'
        ? `project:${localProjectId}`
        : null;
    },
    querySelectorAll(selector) {
      return selector==='[data-app-action-sidebar-thread-row]'
        ? rows
        : [];
    },
  };
  for(const item of rows)item.container=value;
  return value;
}

function sidebar(containers) {
  return {
    querySelectorAll(selector) {
      return selector==='[data-sidebar-project-container-id]'
        ? containers
        : [];
    },
  };
}

const localProjects={
  [CABINET_LOCAL]:{id:CABINET_LOCAL,name:'Cabinet',rootPaths:['/Users/longbiao/Documents/Cabinet']},
  [DEVELOPMENT_LOCAL]:{id:DEVELOPMENT_LOCAL,name:'Development',rootPaths:['/Users/longbiao/Documents/Development','/Users/longbiao/Documents/Cabinet']},
};
const serverProjects=[
  {id:CABINET_SERVER,name:'Cabinet',roots:[{path:'/Users/longbiao/Documents/Cabinet'}]},
  {id:DEVELOPMENT_SERVER,name:'Development',roots:[{path:'/Users/longbiao/Documents/Development'},{path:'/Users/longbiao/Documents/Cabinet'}]},
];

test('thread ids accept the rendered local prefix and reject non-thread values', () => {
  assert.equal(normalizeThreadID(`local:${THREAD_A}`),THREAD_A);
  assert.equal(normalizeThreadID(THREAD_A),THREAD_A);
  assert.equal(normalizeThreadID('local:'),null);
  assert.equal(normalizeThreadID('project:91a821ba-6784-4d3b-9259-7077b99fe4d1'),null);
});

test('local project resolves to the unique app-server project by name and roots', () => {
  assert.deepEqual(
    resolveServerProject({localProjectId:CABINET_LOCAL,localProjects,serverProjects}),
    {status:'resolved',serverProjectId:CABINET_SERVER},
  );
  assert.equal(
    resolveServerProject({
      localProjectId:CABINET_LOCAL,
      localProjects,
      serverProjects:[
        ...serverProjects,
        {id:'duplicate',name:'Cabinet',roots:[{path:'/Users/longbiao/Documents/Cabinet'}]},
      ],
    }).status,
    'unknown',
  );
});

test('sidebar collection reads only threads inside their exact project container', () => {
  const cabinet=container(CABINET_LOCAL,[row(THREAD_A,'专员 #763')]);
  const development=container(DEVELOPMENT_LOCAL,[row(THREAD_B,'专员 #600')]);
  assert.deepEqual(
    collectSidebarAssignments(sidebar([cabinet,development])),
    [
      {threadId:THREAD_A,localProjectId:CABINET_LOCAL,title:'专员 #763'},
      {threadId:THREAD_B,localProjectId:DEVELOPMENT_LOCAL,title:'专员 #600'},
    ],
  );
});

test('new and moved threads write; pre-existing unbound debt stays for controlled backfill', () => {
  const baseline=new Map([
    [THREAD_A,CABINET_LOCAL],
    [THREAD_C,CABINET_LOCAL],
  ]);
  const current=[
    {threadId:THREAD_A,localProjectId:CABINET_LOCAL},
    {threadId:THREAD_B,localProjectId:DEVELOPMENT_LOCAL},
    {threadId:THREAD_C,localProjectId:DEVELOPMENT_LOCAL},
  ];
  const threadProjectById={
    [THREAD_A]:null,
    [THREAD_B]:null,
    [THREAD_C]:null,
  };
  const ops=planPersistence({
    baseline,
    current,
    threadProjectById,
    serverProjectByLocalId:{
      [CABINET_LOCAL]:CABINET_SERVER,
      [DEVELOPMENT_LOCAL]:DEVELOPMENT_SERVER,
    },
  });
  assert.deepEqual(
    ops.filter(item=>item.status==='write').map(item=>item.threadId).sort(),
    [THREAD_B,THREAD_C],
  );
  assert.equal(ops.length,2);
});

test('pre-existing unbound thread is not silently mass-backfilled at startup', () => {
  const baseline=new Map([[THREAD_A,CABINET_LOCAL]]);
  const ops=planPersistence({
    baseline,
    current:[{threadId:THREAD_A,localProjectId:CABINET_LOCAL}],
    threadProjectById:{[THREAD_A]:null},
    serverProjectByLocalId:{[CABINET_LOCAL]:CABINET_SERVER},
  });
  assert.deepEqual(ops,[]);
});

test('restart sees the persisted project and does not write again', () => {
  const baseline=new Map([[THREAD_B,DEVELOPMENT_LOCAL]]);
  const ops=planPersistence({
    baseline,
    current:[{threadId:THREAD_B,localProjectId:DEVELOPMENT_LOCAL}],
    threadProjectById:{[THREAD_B]:DEVELOPMENT_SERVER},
    serverProjectByLocalId:{[DEVELOPMENT_LOCAL]:DEVELOPMENT_SERVER},
  });
  assert.deepEqual(ops,[]);
});

test('unmapped or ambiguous project remains unknown and is never written', () => {
  const ops=planPersistence({
    baseline:new Map(),
    current:[{threadId:THREAD_A,localProjectId:'unknown-project'}],
    threadProjectById:{[THREAD_A]:null},
    serverProjectByLocalId:{},
  });
  assert.deepEqual(ops,[{threadId:THREAD_A,localProjectId:'unknown-project',status:'unknown',reason:'project-not-mapped'}]);
});

test('guard persists a new thread, follows a move, and stays clean after restart', async () => {
  const assignments={[THREAD_A]:{projectKind:'local',projectId:CABINET_LOCAL}};
  const store={
    [THREAD_A]:null,
    [THREAD_B]:null,
    [THREAD_C]:null,
  };
  const writes=[];
  const bootstrap=async()=>({
    globalStateEntries:[
      {key:'local-projects',value:localProjects},
      {key:'thread-project-assignments',value:assignments},
      {key:'projectless-thread-ids',value:[]},
    ],
  });
  const request=async(method,params)=>{
    if(method==='project/list')return{data:serverProjects,nextCursor:null};
    if(method==='thread/read'){
      return{thread:{id:params.threadId,projectId:store[params.threadId]??null}};
    }
    if(method==='thread/metadata/update'){
      writes.push({...params});
      store[params.threadId]=params.projectId;
      return{thread:{id:params.threadId,projectId:params.projectId}};
    }
    throw new Error(`unexpected request ${method}`);
  };
  const cabinet=container(CABINET_LOCAL,[row(THREAD_A,'专员 #763')]);
  const development=container(DEVELOPMENT_LOCAL,[]);
  const sidebarDocument=sidebar([cabinet,development]);
  sidebarDocument.documentElement={};
  const guard=createProjectPersistenceGuard({
    sidebarDocument,
    request,
    bootstrap,
    setIntervalFn:()=>null,
    clearIntervalFn:()=>{},
    MutationObserverClass:null,
  });
  guard.start();
  await guard.initialize();
  await guard.tick();
  assert.deepEqual(writes,[]);

  development.rows.push(row(THREAD_B,'专员 #600'));
  const newRow=development.rows.at(-1);
  newRow.container=development;
  await guard.tick();
  assert.deepEqual(writes,[{threadId:THREAD_B,projectId:DEVELOPMENT_SERVER}]);
  assert.equal(store[THREAD_B],DEVELOPMENT_SERVER);

  development.rows.splice(development.rows.indexOf(newRow),1);
  cabinet.rows.push(newRow);
  newRow.container=cabinet;
  assignments[THREAD_B]={projectKind:'local',projectId:CABINET_LOCAL};
  await guard.tick();
  assert.deepEqual(writes.at(-1),{threadId:THREAD_B,projectId:CABINET_SERVER});
  assert.equal(store[THREAD_B],CABINET_SERVER);
  guard.dispose();

  const restarted=createProjectPersistenceGuard({
    sidebarDocument:sidebar([container(CABINET_LOCAL,[row(THREAD_A),row(THREAD_B)])]),
    request,
    bootstrap,
    setIntervalFn:()=>null,
    clearIntervalFn:()=>{},
    MutationObserverClass:null,
  });
  restarted.start();
  await restarted.initialize();
  const before=writes.length;
  await restarted.tick();
  assert.equal(writes.length,before);
  restarted.dispose();
});

test('a failed thread read stays unknown and never writes by default', async () => {
  const writes=[];
  const guard=createProjectPersistenceGuard({
    sidebarDocument:sidebar([
      container(DEVELOPMENT_LOCAL,[row(THREAD_B,'专员 #600')]),
    ]),
    request:async(method)=>{
      if(method==='project/list')return{data:serverProjects,nextCursor:null};
      if(method==='thread/read')throw new Error('thread_not_found');
      if(method==='thread/metadata/update'){
        writes.push(method);
        return{};
      }
      throw new Error(`unexpected request ${method}`);
    },
    bootstrap:async()=>({
      globalStateEntries:[
        {key:'local-projects',value:localProjects},
        {key:'thread-project-assignments',value:{}},
        {key:'projectless-thread-ids',value:[]},
      ],
    }),
    setIntervalFn:()=>null,
    clearIntervalFn:()=>{},
    MutationObserverClass:null,
  });
  guard.start();
  await guard.initialize();
  await guard.tick();
  assert.deepEqual(writes,[]);
  assert.equal(guard.status().unknowns[0].reason,'thread-read-failed');
  guard.dispose();
});

function managedPage(epoch='epoch-a',authority=null){
  const role='supervisor-specialist';
  const timers=new Set();
  const page={
    document:{querySelectorAll:()=>[],documentElement:{dataset:{codexPlusWindowRole:role}}},
    location:new URL('app://-/index.html?smart-shadow.managed-codex-role='+role+
      '&smart-shadow.managed-codex-nonce=fixture'),
    __smartShadowCodexWindowRole:{schemaVersion:1,roleId:role,windowBindingId:'fixture-'+role,
      targetId:'page-1',windowId:'native-1',documentEpoch:epoch,bundleSHA256:'a'.repeat(64)},
    MutationObserver:class {},
    __smartShadowManagedSidebar:{},
    electronBridge:{sendMessageFromView:()=>assert.fail('unexpected request')},
    setInterval(fn){timers.add(fn);return fn;},
    clearInterval(fn){timers.delete(fn);},
  };
  const bundle=readFileSync(new URL('../skill/runtime/codex-plus.bundle.js',import.meta.url),'utf8');
  const first=readFileSync(new URL('../skill/runtime/managed-codex-window.js',import.meta.url),'utf8');
  const persistence=readFileSync(new URL('../skill/runtime/project-persistence.js',import.meta.url),'utf8');
  const preamble=bundle.slice(0,bundle.indexOf(first));
  assert.match(preamble,/function managedPageIdentity/);
  const events={};
  Object.assign(page,{URL,setTimeout,clearTimeout,addEventListener:(name,fn)=>{events[name]=fn;}});
  const relay=authority?['receipt-store.js','supervisor-relay.js']
    .map(file=>readFileSync(new URL('../skill/runtime/' + file,import.meta.url),'utf8')).join('\n'):'';
  Object.assign(page,{structuredClone,__smartShadowCodexUseAuthority:authority});
  const install=()=>vm.runInNewContext(preamble+relay+';\n'+persistence+'\n})();',page);
  install();
  return {page,timers,events,install,api:page.__codexPlusProjectPersistenceFactory};
}

test('missing sidebar bootstrap is diagnosable, bounded and safe on late preload',async()=>{
  const {page,timers,api:{autoInstall,diagnostics}}=managedPage();
  let legacyReads=0;
  page.electronBridge.getInitialSidebarBootstrap=()=>{legacyReads++;};
  assert.equal(autoInstall(page),null);
  assert.equal(autoInstall(page),null);
  assert.equal(legacyReads,0);
  assert.equal(timers.size,1);
  assert.deepEqual({...diagnostics()},{
    phase:'waiting',reason:'sidebar-bootstrap-unavailable',exhausted:false,
  });
  const [retry]=timers;
  for(let i=0;i<60;i++)retry();
  assert.equal(timers.size,0);
  assert.deepEqual({...diagnostics()},{
    phase:'blocked',reason:'sidebar-bootstrap-unavailable',exhausted:true,
  });
  let calls=0;
  page.__smartShadowManagedSidebar.read=async()=>{calls++;return null;};
  const guard=autoInstall(page);
  assert.equal(autoInstall(page),guard);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal(diagnostics().reason,'initialization-failed');
  guard.dispose();
});

test('managed bootstrap requires the exact writer and refuses a changed binding in flight',async()=>{
  const {page,timers,api:{autoInstall,diagnostics}}=managedPage();
  let read=0;
  let release;
  page.__smartShadowManagedSidebar.read=()=>new Promise(resolve=>{
    read++;release=resolve;
  });
  const role=page.__smartShadowCodexWindowRole;
  role.windowBindingId='other';
  assert.equal(autoInstall(page),null);
  assert.equal(diagnostics().reason,'managed-page-unverified');
  assert.equal(read,0);
  role.windowBindingId='fixture-'+role.roleId;
  const [retry]=timers;
  retry();
  const guard=page.__codexPlusProjectPersistence;
  assert.equal(timers.size,0);
  assert.equal(read,1);
  assert.equal(autoInstall(page),guard);
  role.windowBindingId='changed';
  release({globalStateEntries:[
    {key:'local-projects',value:{}},{key:'thread-project-assignments',value:{}},{key:'projectless-thread-ids',value:[]}
  ]});
  await assert.rejects(guard.initialize(),/binding changed/);
  assert.equal(diagnostics().reason,'page-binding-changed');
  guard.dispose();
});

test('duplicate local roots and duplicate sidebar parents cannot pick a writer by order',()=>{
  const duplicate={...localProjects,[THREAD_C]:{...localProjects[CABINET_LOCAL],id:THREAD_C}};
  assert.equal(resolveServerProject({
    localProjectId:CABINET_LOCAL,localProjects:duplicate,serverProjects
  }).reason,'local-project-ambiguous');
  const rows=collectSidebarAssignments(sidebar([
    container(CABINET_LOCAL,[row(THREAD_A)]),
    container(DEVELOPMENT_LOCAL,[row(THREAD_A)]),
  ]));
  assert.equal(rows[0].reason,'sidebar-project-ambiguous');
  assert.deepEqual(planPersistence({current:rows,serverProjectByLocalId:{
    [CABINET_LOCAL]:CABINET_SERVER,[DEVELOPMENT_LOCAL]:DEVELOPMENT_SERVER,
  }}),[]);
});

test('mismatched thread reads and a move during read cannot bind the wrong project',async()=>{
  for(const move of [false,true]){
    const source=container(CABINET_LOCAL,[row(THREAD_A)]);
    const target=container(DEVELOPMENT_LOCAL,[]);
    const writes=[];
    const guard=createProjectPersistenceGuard({
      sidebarDocument:sidebar([source,target]),
      bootstrap:async()=>({globalStateEntries:[
        {key:'local-projects',value:localProjects},{key:'thread-project-assignments',value:{}},
        {key:'projectless-thread-ids',value:[]},
      ]}),
      request:async(method,params)=>{
        if(method==='project/list')return{data:serverProjects,nextCursor:null};
        if(method==='thread/read'){
          if(move){
            target.rows.push(source.rows.pop());
            target.rows[0].container=target;
          }
          return {thread:{id:move?THREAD_A:THREAD_B,projectId:null}};
        }
        writes.push(params);
      },
      setIntervalFn:()=>null,MutationObserverClass:null,
    });
    guard.start();
    await guard.initialize();
    await guard.tick();
    assert.deepEqual(writes,[]);
    guard.dispose();
  }
});


test('managed loader rejects missing identity or a secretary before starting any module',()=>{
  for(const key of ['windowId','targetId','documentEpoch','bundleSHA256','windowBindingId','roleId','alias']){
    const {page,install}=managedPage();
    delete page.__codexPlusProjectPersistenceFactory;
    if(key==='roleId'){
      page.location.searchParams.set('smart-shadow.managed-codex-role','secretary-office');
      page.__smartShadowCodexWindowRole.roleId='secretary-office';
      page.__smartShadowCodexWindowRole.windowBindingId='fixture-secretary-office';
    }else if(key==='alias'){
      page.__smartShadowWindowRole={...page.__smartShadowCodexWindowRole,windowId:'native-2'};
    }else delete page.__smartShadowCodexWindowRole[key];
    install();
    assert.equal(page.__codexPlusProjectPersistenceFactory,undefined);
  }
});

test('same document must supply a complete non-conflicting baseline before any request',async()=>{
  const good=[
    {key:'local-projects',value:localProjects},
    {key:'thread-project-assignments',value:{[THREAD_A]:{projectKind:'local',projectId:CABINET_LOCAL}}},
    {key:'projectless-thread-ids',value:[]},
  ];
  for(const entries of [[{key:'local-projects',value:Object.values(localProjects)},...good.slice(1)],
      [...good,good[0]], [...good,good[1]],good.slice(0,2),good.slice(1),[good[0],good[2]],
      [...good,good[2]],[...good.slice(0,2),{...good[2],value:[THREAD_A]}]]){
    const {page,api}=managedPage();
    let requests=0;
    page.electronBridge.sendMessageFromView=()=>requests++;
    page.__smartShadowManagedSidebar.read=async()=>({documentEpoch:'epoch-a',globalStateEntries:entries});
    const guard=api.autoInstall(page);
    await assert.rejects(guard.initialize());
    assert.equal(requests,0);
    assert.equal(guard.diagnostics().baselineVerified,false);
    guard.dispose();
  }
});

test('bootstrap from another document cannot be adopted after navigation or reattachment',async()=>{
  for(const change of ['documentEpoch','windowId','targetId','pagehide','replaceBridge','replaceReader','replaceRead','staleData','missingEpoch']){
    const {page,events,api}=managedPage();
    let requests=0;
    page.electronBridge.sendMessageFromView=()=>requests++;
    page.__smartShadowManagedSidebar.read=async()=>{
      if(change==='pagehide')events.pagehide();
      else if(change==='replaceBridge')page.electronBridge={...page.electronBridge};
      else if(change==='replaceReader')page.__smartShadowManagedSidebar={...page.__smartShadowManagedSidebar};
      else if(change==='replaceRead')page.__smartShadowManagedSidebar.read=async()=>null;
      else if(!['staleData','missingEpoch'].includes(change))page.__smartShadowCodexWindowRole[change]='changed';
      return {documentEpoch:change==='missingEpoch'?undefined:change==='staleData'?'epoch-b':'epoch-a',globalStateEntries:[
        {key:'local-projects',value:localProjects},
        {key:'thread-project-assignments',value:{}},
        {key:'projectless-thread-ids',value:[]},
      ]};
    };
    const guard=api.autoInstall(page);
    await assert.rejects(guard.initialize(),/binding changed|document changed/);
    assert.equal(requests,0);
    assert.equal(guard.diagnostics().baselineVerified,false);
    guard.dispose();
  }
});

test('same-document sidebar baseline with one mapping becomes ready without touching a thread',async()=>{
  const {page,api}=managedPage();
  const requests=[];
  page.__smartShadowManagedSidebar.read=async()=>({
    documentEpoch:'epoch-a',globalStateEntries:[
      {key:'local-projects',value:localProjects},
      {key:'thread-project-assignments',value:{[THREAD_A]:{projectKind:'local',projectId:CABINET_LOCAL}}},
      {key:'projectless-thread-ids',value:[THREAD_B]},
    ],
  });
  page.electronBridge.sendMessageFromView=({request})=>{
    requests.push(request.method);
    throw new Error('mcp-request is not implemented in Electron');
  };
  const guard=api.autoInstall(page);
  await guard.initialize();
  await guard.tick();
  assert.equal(guard.diagnostics().baselineVerified,true);
  assert.equal(guard.diagnostics().phase,'ready');
  assert.deepEqual(requests,[]);
  guard.dispose();
});


test('refresh requires a freshly signed dictionary from the new document',async()=>{
  const entries=[
    {key:'local-projects',value:{sample:{rootPaths:['/demo']}}},
    {key:'thread-project-assignments',value:{[THREAD_A]:{projectKind:'local',projectId:'sample'}}},
    {key:'projectless-thread-ids',value:[THREAD_B]},
  ];
  const requests=[];
  async function start(epoch,signature){
    const {page,events,api}=managedPage(epoch);
    page.__smartShadowManagedSidebar=Object.freeze({
      async read(){
        assert.equal(this,page.__smartShadowManagedSidebar);
        return {documentEpoch:signature,globalStateEntries:entries};
      }
    });
    page.electronBridge.sendMessageFromView=({request})=>{
      requests.push(request.method);
      throw new Error('mcp-request is not implemented in Electron');
    };
    return {guard:api.autoInstall(page),events};
  }
  const first=await start('epoch-a','epoch-a');
  await first.guard.initialize();
  assert.equal(first.guard.diagnostics().phase,'ready');
  first.events.pagehide();
  assert.equal(first.guard.diagnostics().phase,'blocked');
  const stale=await start('epoch-b','epoch-a');
  await assert.rejects(stale.guard.initialize(),/sidebar document changed/);
  assert.equal(stale.guard.diagnostics().baselineVerified,false);
  const fresh=await start('epoch-b','epoch-b');
  await fresh.guard.initialize();
  assert.equal(fresh.guard.diagnostics().phase,'ready');
  assert.equal(fresh.guard.status().baselineCount,2);
  assert.deepEqual(requests,[]);
  for(const item of [first,stale,fresh])item.guard.dispose();
});

test('mixed sidebar preserves remote and orphan assignments without granting message access',async()=>{
  const none='00000000-0000-0000-0000-000000000004';
  const entries=[
    {key:'local-projects',value:{sample:{rootPaths:['/demo']}}},
    {key:'thread-project-assignments',value:{
      [THREAD_A]:{projectKind:'local',projectId:'sample'},
      [THREAD_B]:{projectKind:'remote',projectId:'sample'},
      [THREAD_C]:{projectKind:'local',projectId:'missing'},
    }},
    {key:'projectless-thread-ids',value:[none]},
  ];
  const snapshot=structuredClone(entries);
  const parsed=projectPersistence.baselineFromBootstrap({globalStateEntries:entries});
  assert.deepEqual([...parsed.excluded],[THREAD_B,THREAD_C]);
  assert.deepEqual([...parsed.baseline],[[THREAD_A,'sample'],[none,null]]);
  const policy={
    subject:'sample',windowBindingId:'fixture-supervisor-specialist',paused:false,
    generation:'1',documentEpoch:'epoch-a',projectId:'server',roleId:'supervisor-specialist',
    targetRole:'manager',messagesEnabled:true,grants:['codex-use/message.enqueue','codex-use/message.result'],
  };
  const {page,api}=managedPage('epoch-a',{current:()=>policy});
  const containerRows=container('sample',[row(THREAD_A),row(THREAD_B),row(THREAD_C)]);
  page.document.querySelectorAll=sidebar([containerRows]).querySelectorAll;
  page.__smartShadowManagedSidebar.read=async()=>({documentEpoch:'epoch-a',globalStateEntries:entries});
  const requests=[];
  page.electronBridge.sendMessageFromView=({request})=>{
    requests.push(request.method);
    throw new Error('mcp-request is not implemented in Electron');
  };
  const guard=api.autoInstall(page);
  await guard.initialize();
  await guard.tick();
  assert.equal(guard.diagnostics().phase,'ready');
  assert.equal(guard.diagnostics().excludedCount,2);
  assert.equal(guard.status().observed,1);
  for(const id of [THREAD_A,THREAD_B,THREAD_C,none]){
    policy.managerThreadId=id;
    policy.threadIds=[id];
    const context=structuredClone(policy);
    assert.equal(page.__codexUse.discover(context).length,0);
    const result=await page.__codexUse.call(context,{
      module:'codex-use',tool:'message.enqueue',arguments:{threadId:id,message:'sample'},requestId:'check',
    });
    assert.equal(result.state,'denied');
  }
  assert.equal(guard.canTarget(THREAD_A,'different'),false);
  assert.deepEqual(requests,[]);
  assert.deepEqual(entries,snapshot);
  const overlapping=structuredClone(entries);
  overlapping[2].value.push(THREAD_B);
  assert.equal(projectPersistence.baselineFromBootstrap({globalStateEntries:overlapping}).status,'unknown');
  guard.dispose();
});

test('an assignment that becomes remote during a thread read cannot be written',async()=>{
  const assignments={};
  const writes=[];
  const guard=createProjectPersistenceGuard({
    sidebarDocument:sidebar([container(CABINET_LOCAL,[row(THREAD_A)])]),
    bootstrap:async()=>({globalStateEntries:[
      {key:'local-projects',value:localProjects},
      {key:'thread-project-assignments',value:assignments},
      {key:'projectless-thread-ids',value:[]},
    ]}),
    request:async(method,params)=>{
      if(method==='project/list')return {data:serverProjects,nextCursor:null};
      if(method==='thread/read'){
        assignments[THREAD_A]={projectKind:'remote',projectId:'remote-project'};
        return {thread:{id:params.threadId,projectId:null}};
      }
      writes.push(method);
    },
    setIntervalFn:()=>null,MutationObserverClass:null,
  });
  guard.start();
  await guard.initialize();
  await guard.tick();
  assert.equal(guard.diagnostics().excludedCount,1);
  assert.equal(guard.canTarget(THREAD_A,CABINET_SERVER),false);
  assert.deepEqual(writes,[]);
  guard.dispose();
});


test('managed initialization shares one delayed read and never polls or infers a server ID',async()=>{
  const {page,timers,api,install}=managedPage();
  let resolveRead,reads=0;
  delete page.electronBridge;
  delete page.MutationObserver;
  page.__smartShadowManagedSidebar.read=()=>new Promise(resolve=>{reads++;resolveRead=resolve;});
  const data={documentEpoch:'epoch-a',globalStateEntries:[
    {key:'local-projects',value:{sample:{rootPaths:['/demo']}}},
    {key:'thread-project-assignments',value:{[THREAD_A]:{projectKind:'local',projectId:'sample'}}},
    {key:'projectless-thread-ids',value:[]},
  ]};
  const first=api.autoInstall(page);
  const pending=first.initialize();
  assert.equal(first.diagnostics().phase,'initializing');
  assert.equal(reads,1);
  const releaseOld=resolveRead;
  install();
  const guard=page.__codexPlusProjectPersistence;
  releaseOld(data);
  await assert.rejects(pending,/disposed/);
  assert.equal(guard.diagnostics().phase,'initializing');
  resolveRead(data);
  await Promise.all([guard.initialize(),guard.tick(),guard.tick()]);
  assert.equal(guard.diagnostics().phase,'ready');
  assert.equal(guard.diagnostics().serverMappingVerified,false);
  assert.equal(guard.canTarget(THREAD_A,'sample'),false);
  page.document.querySelectorAll=sidebar([container('other',[row(THREAD_A)])]).querySelectorAll;
  assert.equal(guard.diagnostics().phase,'partial');
  assert.equal(guard.diagnostics().unresolved,1);
  page.document.querySelectorAll=sidebar([container('sample',[row(THREAD_A)])]).querySelectorAll;
  assert.equal(guard.status().observed,1);
  assert.equal(guard.diagnostics().phase,'ready');
  assert.equal(guard.status().written,0);
  assert.equal(reads,2);
  assert.equal(timers.size,0);
  guard.dispose();
});

test('rejected host snapshot stays blocked without resubmitting on inspection',async()=>{
  const {page,timers,api}=managedPage();
  let reads=0;
  page.__smartShadowManagedSidebar.read=async()=>{reads++;throw new Error('unavailable');};
  const guard=api.autoInstall(page);
  await assert.rejects(guard.initialize(),/unavailable/);
  await assert.rejects(guard.tick(),/unavailable/);
  assert.equal(guard.diagnostics().phase,'blocked');
  assert.equal(reads,1);
  assert.equal(timers.size,0);
  guard.dispose();
});
