(function(root,factory){
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  // A previous bundle may still be waiting for preload. Replace only the
  // pending bootstrap timer, never an active guard or its in-flight work.
  if(root.__codexPlusProjectPersistenceRetry&&!root.__codexPlusProjectPersistence){
    root.clearInterval(root.__codexPlusProjectPersistenceRetry);
    root.__codexPlusProjectPersistenceRetry=null;
  }
  // A managed injection owns one document snapshot. Never reuse a failed
  // legacy writer (or a late response from it) across bundle replacements.
  if(root.location?.protocol==='app:'&&root.__codexPlusProjectPersistence){
    root.__codexPlusProjectPersistence.dispose();
    delete root.__codexPlusProjectPersistence;
  }
  root.__codexPlusProjectPersistenceFactory=api;
  api.autoInstall(root);
})(typeof globalThis==='object'?globalThis:this,function(root){
  const VERSION=2;
  const PROJECT_CONTAINER='[data-sidebar-project-container-id]';
  const THREAD_ROW='[data-app-action-sidebar-thread-row]';
  const DEFAULT_INTERVAL_MS=1500;
  const REQUEST_TIMEOUT_MS=8000;
  const PROJECT_CACHE_MS=30000;

  function normalizeThreadID(value){
    if(typeof value!=='string')return null;
    const raw=value.trim();
    const id=raw.startsWith('local:')?raw.slice('local:'.length):raw;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
      .test(id)
      ? id
      : null;
  }

  function normalizePath(value){
    let path=typeof value==='string'?value.trim():'';
    if(!path)return'';
    path=path.replace(/\\/gu,'/').replace(/\/+/gu,'/');
    if(path.length>1)path=path.replace(/\/+$/u,'');
    return path;
  }

  function rootKeyList(roots){
    if(!Array.isArray(roots))return[];
    return [...new Set(roots
      .map(item=>normalizePath(item&&typeof item==='object'?item.path:item))
      .filter(Boolean))]
      .sort();
  }

  function sameRoots(left,right){
    const a=rootKeyList(left);
    const b=rootKeyList(right);
    return a.length===b.length&&a.every((item,index)=>item===b[index]);
  }

  function findLocalProject(localProjects,localProjectId){
    if(!localProjects||typeof localProjects!=='object')return null;
    const matches=Object.entries(localProjects).filter(([key,project])=>
      project&&typeof project==='object'&&(key===localProjectId||project.id===localProjectId)
    );
    if(matches.length!==1)return null;
    const project=matches[0][1];
    return !project.id||project.id===localProjectId?project:null;
  }

  function resolveServerProject({localProjectId,localProjects,serverProjects}){
    const local=findLocalProject(localProjects,localProjectId);
    if(!local)return{status:'unknown',reason:'local-project-missing'};
    const roots=rootKeyList(local.rootPaths);
    if(roots.length===0)return{status:'unknown',reason:'local-project-roots-missing'};
    const candidates=(Array.isArray(serverProjects)?serverProjects:[])
      .filter(project=>
        project&&typeof project.id==='string'&&
        sameRoots(project.roots,roots)
      );
    if(Object.values(localProjects).filter(project=>sameRoots(project?.rootPaths,roots)).length>1){
      return{status:'unknown',reason:'local-project-ambiguous'};
    }
    if(candidates.length===1&&candidates[0].id.trim()){
      return{status:'resolved',serverProjectId:candidates[0].id};
    }
    return{
      status:'unknown',
      reason:candidates.length===0?'project-not-mapped':'project-ambiguous',
    };
  }

  function buildServerProjectMap(localProjects,serverProjects){
    const resolved={};
    const unknown=[];
    if(!localProjects||typeof localProjects!=='object')return{resolved,unknown};
    for(const [key,project] of Object.entries(localProjects)){
      if(!project||typeof project!=='object')continue;
      const localProjectId=String(project.id||key||'').trim();
      if(!localProjectId)continue;
      const result=resolveServerProject({
        localProjectId,
        localProjects,
        serverProjects,
      });
      if(result.status==='resolved'){
        resolved[localProjectId]=result.serverProjectId;
      }else{
        unknown.push({localProjectId,reason:result.reason});
      }
    }
    return{resolved,unknown};
  }

  function collectSidebarAssignments(sidebarDocument){
    if(!sidebarDocument||typeof sidebarDocument.querySelectorAll!=='function'){
      return[];
    }
    const byThread=new Map();
    for(const container of sidebarDocument.querySelectorAll(PROJECT_CONTAINER)){
      const rawID=container?.getAttribute?.('data-sidebar-project-container-id');
      if(typeof rawID!=='string'||!rawID.startsWith('project:'))continue;
      const localProjectId=rawID.slice('project:'.length).trim();
      if(!localProjectId)continue;
      for(const rowElement of container.querySelectorAll(THREAD_ROW)){
        const owner=rowElement?.closest?.(PROJECT_CONTAINER);
        if(owner!==container)continue;
        const threadId=normalizeThreadID(
          rowElement.getAttribute?.('data-app-action-sidebar-thread-id')
        );
        if(!threadId)continue;
        const title=(
          rowElement.getAttribute?.('data-app-action-sidebar-thread-title')??''
        ).trim();
        const previous=byThread.get(threadId);
        if(previous&&previous.localProjectId!==localProjectId){
          byThread.set(threadId,{threadId,localProjectId:null,reason:'sidebar-project-ambiguous'});
        }else if(!previous){
          byThread.set(threadId,{threadId,localProjectId,title});
        }
      }
    }
    return[...byThread.values()];
  }

  function planPersistence({
    baseline,
    current,
    threadProjectById,
    serverProjectByLocalId,
  }){
    const base=baseline instanceof Map?baseline:new Map();
    const seen=new Set();
    const ops=[];
    for(const item of Array.isArray(current)?current:[]){
      const threadId=normalizeThreadID(item?.threadId);
      const localProjectId=typeof item?.localProjectId==='string'
        ?item.localProjectId.trim()
        :'';
      if(!threadId||!localProjectId||seen.has(threadId))continue;
      seen.add(threadId);
      if(base.has(threadId)&&base.get(threadId)===localProjectId)continue;
      const serverProjectId=serverProjectByLocalId?.[localProjectId];
      if(!serverProjectId){
        ops.push({
          threadId,
          localProjectId,
          status:'unknown',
          reason:'project-not-mapped',
        });
        continue;
      }
      if(threadProjectById?.[threadId]===serverProjectId){
        ops.push({
          threadId,
          localProjectId,
          serverProjectId,
          status:'consistent',
        });
        continue;
      }
      ops.push({
        threadId,
        localProjectId,
        serverProjectId,
        status:'write',
      });
    }
    return ops;
  }

  function globalStateValue(bootstrap,key){
    const entries=Array.isArray(bootstrap?.globalStateEntries)
      ?bootstrap.globalStateEntries
      :[];
    const matches=entries.filter(item=>item?.key===key);
    return matches.length===1?matches[0].value:undefined;
  }

  function baselineFromBootstrap(bootstrap){
    const assignments=globalStateValue(bootstrap,'thread-project-assignments');
    if(assignments===null||typeof assignments!=='object'||Array.isArray(assignments)){
      return{status:'unknown',reason:'thread-project-assignments-unavailable'};
    }
    const projectless=globalStateValue(bootstrap,'projectless-thread-ids');
    if(!Array.isArray(projectless)){
      return{status:'unknown',reason:'projectless-thread-ids-unavailable'};
    }
    const projects=globalStateValue(bootstrap,'local-projects');
    if(!projects||typeof projects!=='object'||Array.isArray(projects)){
      return{status:'unknown',reason:'local-projects-unavailable'};
    }
    const baseline=new Map();
    // These assignments exist, but this local writer does not own them.
    const excluded=new Set();
    for(const [rawThreadId,assignment] of Object.entries(assignments)){
      const threadId=normalizeThreadID(rawThreadId);
      if(!threadId||baseline.has(threadId)||excluded.has(threadId)){
        return{status:'unknown',reason:'assignment-identity-invalid'};
      }
      const localProjectId=typeof assignment?.projectId==='string'?assignment.projectId.trim():'';
      if(assignment?.projectKind!=='local'||!localProjectId||
          !Object.hasOwn(projects,localProjectId)||!findLocalProject(projects,localProjectId)){
        excluded.add(threadId);
        continue;
      }
      baseline.set(threadId,localProjectId);
    }
    for(const rawThreadId of projectless){
      const threadId=normalizeThreadID(rawThreadId);
      if(!threadId||baseline.has(threadId)||excluded.has(threadId)){
        return{status:'unknown',reason:'projectless-identity-conflict'};
      }
      baseline.set(threadId,null);
    }
    return{status:'ready',baseline,excluded};
  }

  async function listAllServerProjects(request){
    const projects=[];
    let cursor=null;
    const seen=new Set();
    do{
      const page=await request('project/list',{cursor,limit:100});
      if(!Array.isArray(page?.data))throw new Error('project list unavailable');
      projects.push(...page.data);
      cursor=page.nextCursor??null;
      if(cursor!==null&&(typeof cursor!=='string'||!cursor||seen.has(cursor))){
        throw new Error('invalid project cursor');
      }
      seen.add(cursor);
    }while(cursor);
    return projects;
  }

  function createProjectPersistenceGuard({
    sidebarDocument,
    request,
    bootstrap,
    intervalMs=DEFAULT_INTERVAL_MS,
    setIntervalFn=root.setInterval?.bind(root),
    clearIntervalFn=root.clearInterval?.bind(root),
    MutationObserverClass=root.MutationObserver,
  }={}){
    if(!sidebarDocument||typeof request!=='function'||typeof bootstrap!=='function'){
      throw new Error('project persistence requires document, request and bootstrap');
    }
    let baselineVerified=false;
    let lastTickFailed=false;
    let started=false;
    let disposed=false;
    let ready=false;
    let initializing=null;
    let ticking=null;
    let interval=null;
    let observer=null;
    let debounce=null;
    let baseline=new Map();
    let verifiedAssignments=new Map();
    let excluded=new Set();
    let localProjects=null;
    let serverProjects=[];
    let serverProjectByLocalId={};
    let projectMap=buildServerProjectMap(null,[]);
    let projectsLoadedAt=0;
    const state={
      version:VERSION,
      started:false,
      ready:false,
      baselineCount:0,
      observed:0,
      written:0,
      consistent:0,
      unknown:0,
      failures:0,
      lastError:null,
      lastWrite:null,
      unknowns:[],
    };

    function setError(error){
      lastTickFailed=true;
      state.failures+=1;
      state.lastError=error instanceof Error?error.message:String(error??'');
    }

    async function loadProjects(force=false){
      const now=Date.now();
      if(!force&&localProjects&&now-projectsLoadedAt<PROJECT_CACHE_MS){
        return;
      }
      baselineVerified=false;
      const data=await bootstrap();
      if(!data||typeof data!=='object'){
        throw new Error('sidebar bootstrap unavailable');
      }
      const parsed=baselineFromBootstrap(data);
      if(parsed.status!=='ready')throw new Error(parsed.reason);
      const nextLocalProjects=globalStateValue(data,'local-projects');
      if(!nextLocalProjects||typeof nextLocalProjects!=='object'||Array.isArray(nextLocalProjects)){
        throw new Error('local projects unavailable');
      }
      const nextServerProjects=await listAllServerProjects(request);
      if(disposed)return;
      localProjects=nextLocalProjects;
      serverProjects=nextServerProjects;
      projectMap=buildServerProjectMap(localProjects,serverProjects);
      serverProjectByLocalId=projectMap.resolved;
      verifiedAssignments=parsed.baseline;
      excluded=parsed.excluded;
      if(!ready){
        baseline=new Map(verifiedAssignments);
        state.baselineCount=baseline.size;
      }
      state.unknowns=projectMap.unknown.slice();
      projectsLoadedAt=now;
      baselineVerified=true;
    }

    async function initialize(){
      if(ready)return;
      if(initializing)return initializing;
      initializing=loadProjects(true).then(()=>{
        if(!disposed){
          ready=true;
          state.ready=true;
        }
      }).finally(()=>{initializing=null;});
      return initializing;
    }

    function canTarget(threadId,projectId){
      if(!started||disposed||!ready||!baselineVerified||lastTickFailed||
          Date.now()-projectsLoadedAt>=PROJECT_CACHE_MS)return false;
      const localId=verifiedAssignments.get(threadId);
      if(!localId||excluded.has(threadId)||!projectId||
          !Object.hasOwn(serverProjectByLocalId,localId)||
          serverProjectByLocalId[localId]!==projectId||baseline.get(threadId)!==localId)return false;
      const row=collectSidebarAssignments(sidebarDocument).find(item=>item.threadId===threadId);
      return !row||row.localProjectId===localId;
    }

    async function tick(){
      if(disposed||!started)return null;
      if(ticking)return ticking;
      ticking=(async()=>{
        try{
          await initialize();
          lastTickFailed=false;
          if(disposed)return null;
          if(Date.now()-projectsLoadedAt>=PROJECT_CACHE_MS){
            await loadProjects();
          }
          const current=collectSidebarAssignments(sidebarDocument)
            .filter(item=>!excluded.has(item.threadId));
          state.observed=current.length;
          const conflicts=current.filter(item=>item.reason);
          state.unknowns=state.unknowns.filter(item=>item.reason!=='sidebar-project-ambiguous');
          state.unknowns.push(...conflicts);
          const candidates=current.filter(item=>!item.reason&&(
            !baseline.has(item.threadId)||baseline.get(item.threadId)!==item.localProjectId
          ));
          if(candidates.length===0)return null;
          const threadProjectById={};
          const unreadableThreadIds=new Set();
          for(const item of candidates){
            if(Object.hasOwn(threadProjectById,item.threadId))continue;
            try{
              const result=await request('thread/read',{
                threadId:item.threadId,
                includeTurns:false,
              });
              if(normalizeThreadID(result?.thread?.id)!==item.threadId){
                throw new Error('thread identity mismatch');
              }
              threadProjectById[item.threadId]=result.thread.projectId??null;
            }catch(error){
              unreadableThreadIds.add(item.threadId);
              setError(error);
            }
          }
          const ops=planPersistence({
            baseline,
            current:candidates,
            threadProjectById,
            serverProjectByLocalId,
          });
          for(const op of ops){
            if(disposed)break;
            if(unreadableThreadIds.has(op.threadId)){
              state.unknown+=1;
              if(!state.unknowns.some(item=>
                item.threadId===op.threadId&&item.reason==='thread-read-failed'
              )){
                state.unknowns.push({
                  threadId:op.threadId,
                  localProjectId:op.localProjectId,
                  reason:'thread-read-failed',
                });
              }
              continue;
            }
            if(op.status==='unknown'){
              state.unknown+=1;
              if(!state.unknowns.some(item=>
                item.threadId===op.threadId&&item.reason===op.reason
              )){
                state.unknowns.push({
                  threadId:op.threadId,
                  localProjectId:op.localProjectId,
                  reason:op.reason,
                });
              }
              continue;
            }
            if(op.status==='consistent'){
              baseline.set(op.threadId,op.localProjectId);
              state.consistent+=1;
              continue;
            }
            if(op.status==='write'){
              // A sidebar move can race the asynchronous thread lookup.
              const latest=await bootstrap();
              const parsed=baselineFromBootstrap(latest);
              if(parsed.status!=='ready')throw new Error(parsed.reason);
              excluded=parsed.excluded;
              verifiedAssignments=parsed.baseline;
              if(disposed||excluded.has(op.threadId))continue;
              const mapping=resolveServerProject({
                localProjectId:op.localProjectId,
                localProjects:globalStateValue(latest,'local-projects'),
                serverProjects,
              });
              if(mapping.status!=='resolved'||mapping.serverProjectId!==op.serverProjectId)continue;
              const live=collectSidebarAssignments(sidebarDocument)
                .find(item=>item.threadId===op.threadId);
              if(live?.localProjectId!==op.localProjectId)continue;
              try{
                const result=await request('thread/metadata/update',{
                  threadId:op.threadId,
                  projectId:op.serverProjectId,
                });
                if(result?.thread?.projectId!==op.serverProjectId){
                  throw new Error('project update was not readable after write');
                }
                baseline.set(op.threadId,op.localProjectId);
                state.written+=1;
                state.lastWrite={
                  threadId:op.threadId,
                  localProjectId:op.localProjectId,
                  serverProjectId:op.serverProjectId,
                };
              }catch(error){
                setError(error);
              }
            }
          }
          const unresolved=state.unknowns.filter(item=>
            item.reason==='sidebar-project-ambiguous'||!baseline.has(item.threadId)||baseline.get(item.threadId)!==item.localProjectId
          );
          state.unknowns=unresolved;
          return ops;
        }catch(error){
          setError(error);
          return null;
        }finally{
          ticking=null;
        }
      })();
      return ticking;
    }

    function schedule(delay=200){
      if(disposed||typeof root.setTimeout!=='function')return;
      if(debounce)root.clearTimeout(debounce);
      debounce=root.setTimeout(()=>{
        debounce=null;
        tick().catch(error=>setError(error));
      },delay);
    }

    function start(){
      if(started||disposed)return;
      started=true;
      state.started=true;
      initialize()
        .then(()=>{
          if(disposed)return;
          tick().catch(error=>setError(error));
          if(typeof MutationObserverClass==='function'){
            observer=new MutationObserverClass(()=>schedule());
            const target=sidebarDocument.documentElement??sidebarDocument.body??sidebarDocument;
            if(target&&typeof observer.observe==='function'){
              observer.observe(target,{
                childList:true,
                subtree:true,
                attributes:true,
                attributeFilter:[
                  'data-app-action-sidebar-thread-id',
                  'data-sidebar-project-container-id',
                ],
              });
            }
          }
          if(typeof setIntervalFn==='function'){
            interval=setIntervalFn(()=>tick().catch(error=>setError(error)),intervalMs);
          }
        })
        .catch(error=>setError(error));
    }

    function dispose(){
      if(disposed)return;
      disposed=true;
      started=false;
      state.started=false;
      if(interval&&typeof clearIntervalFn==='function')clearIntervalFn(interval);
      interval=null;
      if(debounce&&typeof root.clearTimeout==='function')root.clearTimeout(debounce);
      debounce=null;
      if(observer&&typeof observer.disconnect==='function')observer.disconnect();
      observer=null;
    }

    function status(){
      return{
        ...state,
        unknowns:state.unknowns.map(item=>({...item})),
        serverProjects:serverProjects.map(project=>({
          id:project.id,
          name:project.name,
          roots:rootKeyList(project.roots),
        })),
      };
    }

    function diagnostics(){
      return{
        phase:disposed?'disposed':!ready?(state.failures?'blocked':'initializing'):
          lastTickFailed||state.unknowns.length?'partial':'ready',
        reason:!ready&&state.failures?'initialization-failed':
          lastTickFailed?'synchronization-failed':state.unknowns.length?'mapping-unresolved':null,
        baselineVerified,
        excludedCount:excluded.size,
        unresolved:state.unknowns.length,
      };
    }

    return{start,dispose,tick,status,initialize,diagnostics,canTarget};
  }

  function createAppServerRequest(clientRoot){
    const pending=new Map();
    let sequence=0;
    let listenerInstalled=false;
    const nextID=()=>{
      sequence+=1;
      return `codex-plus-project-persistence-${Date.now()}-${sequence}`;
    };
    const ensureListener=()=>{
      if(listenerInstalled)return;
      listenerInstalled=true;
      clientRoot.addEventListener('message',event=>{
        const data=event?.data;
        if(data?.type!=='mcp-response'||!data.message?.id)return;
        const entry=pending.get(data.message.id);
        if(!entry)return;
        pending.delete(data.message.id);
        clientRoot.clearTimeout(entry.timer);
        if(data.message.error){
          entry.reject(new Error(
            data.message.error.message||'Codex page request failed'
          ));
        }else{
          entry.resolve(data.message.result??{});
        }
      });
    };
    return function request(method,params){
      if(clientRoot.location?.protocol==='app:')return Promise.reject(new Error('managed page is read-only'));
      const bridge=clientRoot.electronBridge;
      if(typeof bridge?.sendMessageFromView!=='function'){
        return Promise.reject(new Error('Codex page bridge unavailable'));
      }
      ensureListener();
      const id=nextID();
      return new Promise((resolve,reject)=>{
        const timer=clientRoot.setTimeout(()=>{
          pending.delete(id);
          reject(new Error(`Codex page request timed out: ${method}`));
        },REQUEST_TIMEOUT_MS);
        pending.set(id,{resolve,reject,timer});
        Promise.resolve(bridge.sendMessageFromView({
          type:'mcp-request',
          hostId:'local',
          request:{id,method,params},
        })).catch(error=>{
          clientRoot.clearTimeout(timer);
          pending.delete(id);
          reject(error);
        });
      });
    };
  }

  // No paths, thread data, host identifiers or raw exceptions in the public probe.
  const exhausted=new WeakSet();
  const startFailed=new WeakSet();

  // The host attests local IDs only. They are not server project IDs.
  // Sample the visible rows on demand, without a polling or write loop.
  function managedSnapshot(sidebarDocument,bootstrap,check){
    let pending, parsed, lastError=null, disposed=false;
    function initialize(){
      if(disposed)return Promise.reject(new Error('disposed'));
      return pending??=bootstrap().then(data=>{
        check();
        if(disposed)throw new Error('disposed');
        const snapshot=baselineFromBootstrap(data);
        if(snapshot.status!=='ready')throw new Error(snapshot.reason);
        parsed=snapshot;
      }).catch(error=>{
        lastError='initialization-failed';
        throw error;
      });
    }
    // The live host verifies these independent records. Never trust an
    // arbitrary proof supplied by the wire request or a legacy relay.
    const authority=root.__smartShadowCodexUseAuthority;
    const current=authority?.current;
    function canTarget(id,projectId,requestPolicy){
      if(!requestPolicy||!authority||authority!==root.__smartShadowCodexUseAuthority||
          typeof current!=='function'||authority.current!==current)return false;
      const policy=current.call(authority);
      if(!policy||policy.documentEpoch!==managedIdentity.documentEpoch||
          policy.windowBindingId!==managedIdentity.windowBindingId||
          policy.subject!==requestPolicy.subject||policy.generation!==requestPolicy.generation||
          policy.targetProof?.senderThreadId!==requestPolicy.targetProof?.senderThreadId||
          !Array.isArray(policy.threadIds)||policy.threadIds.length!==1||policy.threadIds[0]!==id)return false;
      if(disposed||!parsed||policy.managerThreadId!==id||
          policy.projectId!==projectId||!projectId||policy.messagesEnabled!==true||
          policy.paused!==false||policy.targetRole!=='manager')return false;
      const proof=policy.targetProof;
      const localId=parsed.baseline.get(id);
      if(!localId||!proof||proof.documentEpoch!==policy.documentEpoch||
          proof.generation!==policy.generation||proof.windowBindingId!==policy.windowBindingId||
          proof.subject!==policy.subject||proof.senderRole!=='secretary'||
          !normalizeThreadID(proof.senderThreadId)||
          normalizeThreadID(proof.senderThreadId).toLowerCase()===id.toLowerCase()||
          !Number.isSafeInteger(proof.expiresAtMs)||proof.expiresAtMs<=Date.now())return false;
      const {registry,server}=proof;
      if(!Array.isArray(registry)||registry.length!==1||
          registry[0]?.managerThreadId!==id||registry[0]?.projectId!==projectId||
          !Array.isArray(server)||server.length!==1||server[0]?.threadId!==id||
          server[0]?.projectId!==projectId||server[0]?.localProjectId!==localId)return false;
      const row=collectSidebarAssignments(sidebarDocument).find(item=>item.threadId===id);
      return !row||(!row.reason&&row.localProjectId===localId);
    }
    function status(){
      let current=!disposed;
      try{check();}catch{current=false;}
      const verified=current&&!!parsed;
      let observed=0,unresolved=0;
      if(verified){
        for(const row of collectSidebarAssignments(sidebarDocument)){
          if(parsed.excluded.has(row.threadId))continue;
          if(row.reason||parsed.baseline.get(row.threadId)!==row.localProjectId)unresolved++;
          else observed++;
        }
      }
      return {
        version:VERSION,mode:'local-read-only',started:!disposed,
        ready:verified&&unresolved===0,baselineVerified:verified,
        baselineCount:verified?parsed.baseline.size:0,excludedCount:verified?parsed.excluded.size:0,
        observed,unresolved,written:0,lastError:current?lastError:'page-binding-changed',
        serverMappingVerified:false,
      };
    }
    function diagnostics(){
      const {mode,baselineVerified,excludedCount,unresolved,lastError,serverMappingVerified}=status();
      return {mode,baselineVerified,excludedCount,unresolved,serverMappingVerified,
        phase:disposed?'disposed':lastError?'blocked':!baselineVerified?'initializing':unresolved?'partial':'ready',
        reason:lastError|| (unresolved?'mapping-unresolved':null)};
    }
    return {initialize,start(){initialize().catch(()=>{});},status,diagnostics,
      async tick(){await initialize();return status();},
      canTarget,dispose(){disposed=true;parsed=null;}};
  }

  function pageBinding(clientRoot){
    if(clientRoot.location?.protocol!=='app:')return 'legacy';
    if(typeof managedPageIdentity!=='function')return null;
    const identity=managedPageIdentity(clientRoot);
    if(!identity||!managedIdentityCurrent?.()||
        clientRoot.document?.documentElement?.dataset?.codexPlusWindowRole!=='supervisor-specialist')return null;
    return JSON.stringify(identity);
  }

  function missingCapability(clientRoot){
    if(typeof clientRoot.document?.querySelectorAll!=='function')return 'document-unavailable';
    if(clientRoot.location?.protocol!=='app:'&&typeof clientRoot.MutationObserver!=='function')return 'observer-unavailable';
    if(clientRoot.location?.protocol!=='app:'&&typeof clientRoot.electronBridge?.sendMessageFromView!=='function')return 'page-bridge-unavailable';
    const read=clientRoot.location?.protocol==='app:'
      ?clientRoot.__smartShadowManagedSidebar?.read
      :clientRoot.electronBridge.getInitialSidebarBootstrap;
    if(typeof read!=='function'){
      return 'sidebar-bootstrap-unavailable';
    }
    if(!pageBinding(clientRoot))return 'managed-page-unverified';
    return null;
  }

  function diagnostics(clientRoot=root){
    const reason=missingCapability(clientRoot);
    const guard=clientRoot.__codexPlusProjectPersistence;
    if(guard&&reason==='managed-page-unverified')return{phase:'blocked',reason:'page-binding-changed',baselineVerified:false};
    if(reason)return{
      phase:clientRoot.__codexPlusProjectPersistenceRetry?'waiting':'blocked',
      reason,exhausted:exhausted.has(clientRoot),
    };
    if(guard)return guard.diagnostics?.()??{phase:'unknown',reason:'legacy-guard'};
    return {phase:'blocked',reason:startFailed.has(clientRoot)?'start-failed':'not-started'};
  }

  function autoInstall(clientRoot){
    if(!clientRoot||typeof clientRoot!=='object'||!clientRoot.document)return null;
    if(clientRoot.__codexPlusProjectPersistence)return clientRoot.__codexPlusProjectPersistence;
    if(missingCapability(clientRoot)){
      if(clientRoot.__codexPlusProjectPersistenceRetry||exhausted.has(clientRoot)||
          typeof clientRoot.setInterval!=='function')return null;
      let attempts=0;
      const timer=clientRoot.setInterval(()=>{
        if(++attempts>=60||clientRoot.__codexPlusProjectPersistence){
          clientRoot.clearInterval(timer);
          clientRoot.__codexPlusProjectPersistenceRetry=null;
          if(!clientRoot.__codexPlusProjectPersistence)exhausted.add(clientRoot);
        }
        if(!clientRoot.__codexPlusProjectPersistence)autoInstall(clientRoot);
      },1000);
      clientRoot.__codexPlusProjectPersistenceRetry=timer;
      return null;
    }
    try{
      const binding=pageBinding(clientRoot);
      const document=clientRoot.document;
      const bridge=clientRoot.electronBridge;
      const reader=binding==='legacy'?bridge:clientRoot.__smartShadowManagedSidebar;
      const method=binding==='legacy'?'getInitialSidebarBootstrap':'read';
      const initialSidebar=reader[method];

      const check=()=>{
        if(clientRoot.document!==document||missingCapability(clientRoot)||pageBinding(clientRoot)!==binding||
            clientRoot.electronBridge!==bridge||reader[method]!==initialSidebar||
            (binding!=='legacy'&&clientRoot.__smartShadowManagedSidebar!==reader)){
          throw new Error('page binding changed');
        }
      };
      const bootstrap=async()=>{
        check();
        const data=binding==='legacy'?await initialSidebar.call(bridge):await readManagedSidebar();
        check();
        return data;
      };
      let guard;
      if(binding==='legacy'){
        const request=createAppServerRequest(clientRoot);
        guard=createProjectPersistenceGuard({
          sidebarDocument:document,bootstrap,
          request:async(method,params)=>{
            check();
            const result=await request(method,params);
            check();
            return result;
          },
        });
      }else{
        guard=managedSnapshot(document,bootstrap,check);
      }
      const canTarget=guard.canTarget;
      guard.canTarget=(threadId,projectId,policy)=>{
        try{check();return canTarget(threadId,projectId,policy);}catch{return false;}
      };
      if(binding!=='legacy'){
        const verify=guard.canTarget;
        managedTargetCheck=(id,projectId,policy)=>
          clientRoot.__codexPlusProjectPersistence===guard&&guard.canTarget===verify&&
          verify(id,projectId,policy);
      }
      const report=guard.diagnostics;
      guard.diagnostics=()=>{
        try{check();}catch{return{phase:'blocked',reason:'page-binding-changed',baselineVerified:false};}
        return report();
      };
      clientRoot.__codexPlusProjectPersistence=guard;
      guard.start();
      if(clientRoot.__codexPlusProjectPersistenceRetry){
        clientRoot.clearInterval(clientRoot.__codexPlusProjectPersistenceRetry);
        clientRoot.__codexPlusProjectPersistenceRetry=null;
      }
      return guard;
    }catch{
      startFailed.add(clientRoot);
      return null;
    }
  }

  return{
    VERSION,
    normalizeThreadID,
    normalizePath,
    resolveServerProject,
    buildServerProjectMap,
    collectSidebarAssignments,
    planPersistence,
    baselineFromBootstrap,
    createProjectPersistenceGuard,
    createAppServerRequest,
    autoInstall,
    diagnostics,
  };
});
