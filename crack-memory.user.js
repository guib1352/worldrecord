// ==UserScript==
// @name         크랙 요약메모리 관리
// @namespace    https://crack.wrtn.ai/
// @version      6.2.2
// @description  단기기억/관계도 자동삭제·일괄삭제, 목표 자동대체, 업데이트 알림·창 자동 열기 설정.
// @match        https://crack.wrtn.ai/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';
  if (window.__cmmEventManager51) return;
  window.__cmmEventManager51 = true;

  const ROOT = 'https://crack-api.wrtn.ai/crack-gen/v3/chats';
  const TYPES = ['shortTerm', 'relationship', 'goal'];
  const LABELS = {shortTerm:'단기기억', relationship:'관계도', goal:'목표'};
  const SETTINGS_KEY = 'cmm-v5-settings'; // v5.0 settings are preserved.
  const ROOM_PREFIX = 'cmm-v51-room:';
  const LOCK_PREFIX = 'cmm-v51-lock:';
  const SIGNAL = /요약\s*메모리\s*업데이트\s*완료/;
  const DEFAULTS = {shortTerm:'manual', relationship:'manual', goal:'manual', goalText:'', noticeEnabled:true, autoOpen:false};
  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const memory = {chat:'', settings:null, context:null, panelTimer:0, log:[], panelHost:null};
  let observedSignals = new WeakSet();
  const highlighted = new Set();
  let jobs=Promise.resolve();

  function read(key, fallback) {
    try { const value=JSON.parse(localStorage.getItem(key)); return value && typeof value==='object' ? value : fallback; }
    catch (_) {return fallback;}
  }
  function save(key, value) {
    try {localStorage.setItem(key,JSON.stringify(value));return true;}
    catch (error) {console.warn('[크랙 요약메모리 관리] 설정 저장 실패',error);return false;}
  }
  function settings() {
    const obj=read(SETTINGS_KEY,{});
    return {...DEFAULTS,
      shortTerm:obj.shortTerm==='auto'?'auto':'manual',
      relationship:obj.relationship==='auto'?'auto':'manual',
      goal:obj.goal==='auto'?'auto':'manual',
      goalText:String(obj.goalText??''),
      noticeEnabled:typeof obj.noticeEnabled==='boolean'?obj.noticeEnabled:obj.sticky!==false,
      autoOpen:obj.autoOpen===true};
  }
  memory.settings=settings();
  function report(text) {
    const line=`${new Date().toLocaleTimeString('ko-KR',{hour12:false})} ${text}`;
    memory.log.unshift(line);memory.log.length=Math.min(memory.log.length,24);
    console.info('[크랙 요약메모리 관리]',text);
    const el=document.getElementById('cmm51-log');if(el)el.textContent=memory.log.slice(0,8).join('\n');
  }
  function chatId() {
    return location.pathname.match(/\/(?:episodes|chats|c)\/([a-f0-9-]{8,})/i)?.[1] || '';
  }
  function token() {
    const raw=document.cookie.match(/(?:^|;\s*)access_token=([^;]+)/)?.[1]||'';
    try {return decodeURIComponent(raw);} catch (_) {return raw;}
  }
  function idOf(row) {return row?.id||row?._id||row?.summaryId||row?.summary_id||'';}
  function signature(row) {return JSON.stringify([row.title||'',row.summary||'',row.updatedAt||'',row.createdAt||'']);}
  function validate(row,type) {
    if(!TYPES.includes(type) || !row || typeof row!=='object')throw Error('메모리 종류 확인 실패');
    if(row.type && row.type!==type)throw Error('요청한 유형과 응답 유형이 다름');
    const id=String(idOf(row));
    if(!/^[a-z\d_-]{5,120}$/i.test(id))throw Error('메모리 ID 확인 실패');
    return id;
  }
  // DP02 / DP08: separate keys prevent notice dismissal and pending writes
  // from overwriting each other across tabs. Read v5 data as a lazy migration.
  function pendingFor(room,type){
    const key=ROOM_PREFIX+room+':pending:'+type;
    const legacy=()=>read(ROOM_PREFIX+room,{}).pending?.[type];
    const entries=read(key,null)??legacy();
    return Object.assign(Object.create(null),entries&&typeof entries==='object'&&!Array.isArray(entries)?entries:{});
  }
  function noticeFor(room){
    const value=read(ROOM_PREFIX+room+':notice',null);
    return value?!!value.notice:!!read(ROOM_PREFIX+room,{}).notice;
  }
  function storePending(room,type,pending){
    if(!save(ROOM_PREFIX+room+':pending:'+type,pending))throw Error('처리 상태 저장 실패');
  }
  function storeNotice(room,notice){
    if(!save(ROOM_PREFIX+room+':notice',{notice}))throw Error('알림 상태 저장 실패');
  }

  function ensureRoom(id){if(!id||id!==chatId())throw Error('채팅방이 변경됨');}
  function wait(ms){return new Promise(resolve=>setTimeout(resolve,ms));}

  async function api(room,method,path,body) {
    ensureRoom(room);
    const access=token();if(!access)throw Error('크랙 로그인 정보 없음');
    const response=await fetch(`${ROOT}/${encodeURIComponent(room)}${path}`,{
      method,credentials:'include',cache:'no-store',signal:AbortSignal.timeout(20000),
      headers:{Authorization:`Bearer ${access}`,'Content-Type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)})
    });
    if(!response.ok)throw Error(`API ${response.status} (${method})`);
    const text=await response.text();if(!text)return {};
    let result;try{result=JSON.parse(text);}catch(_){throw Error('API 응답 형식 오류');}
    if(result.success===false || /^(?:FAIL|FAILED|ERROR)$/i.test(String(result.result||'')))throw Error('서버가 요청을 거부함');
    return result;
  }
  async function list(room,type){
    if(!TYPES.includes(type))throw Error('허용되지 않은 유형');
    let cursor='',page=0;const all=[],seen=new Set();
    do {
      if(++page>10)throw Error('목록 페이지 초과');
      let path=`/summaries?limit=20&type=${type}&orderBy=newest`;
      if(cursor)path+=`&cursor=${encodeURIComponent(cursor)}`;
      const response=await api(room,'GET',path);
      const data=response.data||response;
      if(!Array.isArray(data.summaries))throw Error(`${LABELS[type]} 조회 형식 오류`);
      for(const row of data.summaries){
        const id=validate(row,type);if(seen.has(id))throw Error('중복 항목 ID');
        seen.add(id);all.push(row);
      }
      if(all.length>200)throw Error('대상 조회 한도 초과');
      if(!data.nextCursor){if(data.hasNext===true)throw Error('페이지 누락');break;}
      cursor=String(data.nextCursor);
      if(!data.summaries.length)throw Error('빈 페이지 오류');
    }while(cursor);
    return all;
  }
  // Typed reads are isolated; reject ambiguous IDs among successful responses.
  async function snapshots(ctx,types=TYPES){
    const settled=await Promise.allSettled(types.map(type=>list(ctx.room,type)));
    check(ctx);
    const result={},seen=new Map(),bad=new Set();
    for(let i=0;i<types.length;i++){
      const type=types[i],entry=settled[i];
      if(entry.status==='rejected'){report(`${LABELS[type]} 조회: ${entry.reason.message}`);continue;}
      result[type]=entry.value;
      for(const row of entry.value){
        const id=validate(row,type),prior=seen.get(id);
        if(prior){bad.add(prior);bad.add(type);}else seen.set(id,type);
      }
    }
    for(const type of bad){delete result[type];report(`${LABELS[type]}: 유형 간 항목 ID 중복 · 처리 중단`);}
    return result;
  }
  function assertDistinct(type,rows,peers){
    const others=new Set(TYPES.filter(t=>t!==type).flatMap(t=>(peers[t]||[]).map(r=>validate(r,t))));
    if(rows.some(r=>others.has(validate(r,type))))throw Error('유형 간 항목 ID 중복 · 처리 중단');
    // If another type was unreadable, an untyped response cannot be cross-checked.
    if(TYPES.some(t=>t!==type&&!peers[t])&&rows.some(r=>!r.type))throw Error('유형 교차 확인 불가 · 처리 중단');
  }
  function content(row){return JSON.stringify([row.title||'',row.summary||'']);}
  function refreshPending(pending,byId){
    for(const id of Object.keys(pending)){
      const row=byId.get(id);
      if(!row){delete pending[id];continue;}
      const now=signature(row);
      if(pending[id]===now)continue;
      let old;try{old=JSON.parse(pending[id]);}catch(_){}
      if(Array.isArray(old)&&old.length===4&&old[0]===(row.title||'')&&old[1]===(row.summary||'')&&old[3]===(row.createdAt||''))pending[id]=now;
      else delete pending[id];
    }
  }
  function index(rows,type){return new Map(rows.map(row=>[validate(row,type),row]));}
  function current(ctx){return ctx===memory.context && ctx.room===chatId();}
  function check(ctx){if(!current(ctx))throw Error('채팅방이 변경됨');}
  // DP11: a room generation cannot publish results into a different room.
  function enqueue(ctx,task){
    jobs=jobs.catch(()=>{}).then(async()=>{
      if(!current(ctx))return;
      try{await task();}catch(err){if(current(ctx))report(err.message);}
    });
    return jobs;
  }

  function lock(room){
    const key=LOCK_PREFIX+room,now=Date.now(),prior=read(key,{});
    if(prior.owner!==owner && prior.until>now)return false;
    return save(key,{owner,until:now+90_000}) && read(key,{}).owner===owner;
  }
  function unlock(room){const key=LOCK_PREFIX+room;if(read(key,{}).owner===owner)localStorage.removeItem(key);}
  async function exclusive(ctx,task){
    check(ctx);
    // Web Locks is atomic across same-origin tabs. Keep the old lease for older browsers.
    if(typeof navigator.locks?.request==='function'){
      return navigator.locks.request(LOCK_PREFIX+ctx.room,async()=>{
        check(ctx);ctx.locked=true;
        try{return await task();}finally{ctx.locked=false;}
      });
    }
    if(!lock(ctx.room))throw Error('다른 탭에서 처리 중 · 다시 시도해주세요');
    const keep=setInterval(()=>{if(read(LOCK_PREFIX+ctx.room,{}).owner===owner)lock(ctx.room);},20000);
    try{return await task();}finally{clearInterval(keep);unlock(ctx.room);}
  }
  function ownLock(ctx){
    check(ctx);
    if(!ctx.locked){
      const lease=read(LOCK_PREFIX+ctx.room,{});
      if(lease.owner!==owner||lease.until<=Date.now())throw Error('작업 잠금이 변경됨');
    }
  }
  // DP03–05: independent policies; the executor has no type-specific branching.
  const POLICIES=Object.freeze({
    shortTerm:Object.freeze({enabled:s=>s.shortTerm==='auto',prepare:()=>({method:'DELETE',done:row=>!row})}),
    relationship:Object.freeze({enabled:s=>s.relationship==='auto',prepare:()=>({method:'DELETE',done:row=>!row})}),
    goal:Object.freeze({enabled:s=>s.goal==='auto',prepare:s=>{
      const text=s.goalText;
      return text.trim()?{method:'PATCH',body:{summary:text},done:row=>!!row&&String(row.summary||'')===text}:null;
    }})
  });
  // DP02: only this type's observed content and persisted targets are reconciled.
  function reconcile(ctx,type,rows,pending){
    const before=ctx.baseline[type],after=index(rows,type);let count=0;
    if(before){
      for(const [id,row] of after){
        const old=before.get(id);
        if(!old||content(old)!==content(row)){pending[id]=signature(row);count++;}
      }
    }
    refreshPending(pending,after);
    // Persist targets before advancing baseline so a storage error cannot absorb a change.
    storePending(ctx.room,type,pending);
    ctx.baseline[type]=after;
    return count;
  }
  function changed(ctx,type,rows){
    const before=ctx.baseline[type];
    return !!before&&rows.some(row=>{
      const old=before.get(validate(row,type));return !old||content(old)!==content(row);
    });
  }
  // DP12: verify one typed batch; advance only confirmed self-authored changes.
  async function executeType(ctx,type,rows,settingsSnapshot,auto=false){
    ownLock(ctx);
    const pending=pendingFor(ctx.room,type),byId=index(rows,type);
    const policy=POLICIES[type];
    if(auto&&(!policy.enabled(settingsSnapshot)||!policy.enabled(memory.settings)))return;
    refreshPending(pending,byId);
    storePending(ctx.room,type,pending);
    const candidates=rows.filter(row=>pending[validate(row,type)]===signature(row));
    if(!candidates.length){if(!auto)report(`${LABELS[type]} 0`);return;}
    const action=policy.prepare(settingsSnapshot);
    if(!action){report('목표 문구 없음');return;}
    const attempted=new Map();
    for(const entry of candidates){
      ownLock(ctx);
      if(auto&&!policy.enabled(memory.settings))break;
      const id=validate(entry,type);
      // Include uncertain responses in verification; a server may have applied a timed-out request.
      attempted.set(id,entry);
      try{
        if(!action.done(entry))await api(ctx.room,action.method,`/summaries/${encodeURIComponent(id)}`,action.body);
      }catch(err){report(`${LABELS[type]}: ${err.message}`);}
    }
    if(!attempted.size){report(`${LABELS[type]} 자동관리 해제 · 미처리 대상 유지`);return;}
    let after;
    for(const delay of [0,350,700,1050]){
      if(delay)await wait(delay);
      ownLock(ctx);
      after=index(await list(ctx.room,type),type);
      ownLock(ctx);
      if([...attempted.keys()].every(id=>action.done(after.get(id))))break;
    }
    const confirmed=[];
    for(const [id,entry] of attempted){
      const observed=after.get(id);
      if(!action.done(observed))continue;
      delete pending[id];confirmed.push([id,entry,observed]);
    }
    storePending(ctx.room,type,pending);
    for(const [id,entry,observed] of confirmed){
      const before=ctx.baseline[type];if(!before)continue;
      if(!observed)before.delete(id);
      else if(String(observed.title||'')===String(entry.title||''))before.set(id,observed);
    }
    report(`${LABELS[type]} ${confirmed.length}${attempted.size>confirmed.length?` (실패 ${attempted.size-confirmed.length})`:''}${candidates.length>attempted.size?` (자동관리 해제 · 미처리 ${candidates.length-attempted.size})`:''}`);
  }
  async function initializeRoom(ctx){
    const snap=await snapshots(ctx);check(ctx);
    for(const type of TYPES)if(snap[type])ctx.baseline[type]=index(snap[type],type);
    report(`감지 준비 ${Object.keys(snap).length}/${TYPES.length}`);
  }
  // DP02: observe and persist targets, independent of the presentation options.
  async function collectTargets(ctx){
    let latest=await snapshots(ctx);ownLock(ctx);
    if(!TYPES.some(t=>latest[t]&&changed(ctx,t,latest[t]))){await wait(900);latest=await snapshots(ctx);ownLock(ctx);}
    await wait(650);latest=await snapshots(ctx);ownLock(ctx);
    let found=0;const ready=[];
    for(const type of TYPES){
      if(!latest[type])continue;
      try{
        const initialized=!!ctx.baseline[type];
        const pending=pendingFor(ctx.room,type);
        found+=reconcile(ctx,type,latest[type],pending);
        if(initialized)ready.push(type);
        else report(`${LABELS[type]} 초기 기준 없음 · 기존 기억은 수동 확인 필요`);
      }catch(err){report(`${LABELS[type]}: ${err.message}`);}
    }
    if(found)report(`업데이트 ${found}개 감지`);
    return {latest,ready};
  }
  // DP03–05: policy selection does not depend on notice or dialog settings.
  async function runAutomatic(ctx,{latest,ready},settingsSnapshot){
    for(const type of ready){
      ownLock(ctx);
      if(!POLICIES[type].enabled(settingsSnapshot))continue;
      try{
        if(!Object.keys(pendingFor(ctx.room,type)).length)continue;
        const rows=await list(ctx.room,type);ownLock(ctx);assertDistinct(type,rows,latest);
        await executeType(ctx,type,rows,settingsSnapshot,true);
      }catch(err){if(!current(ctx))throw err;report(`${LABELS[type]}: ${err.message}`);}
    }
  }
  async function handleSignal(ctx,settingsSnapshot){
    await exclusive(ctx,async()=>{
      const targets=await collectTargets(ctx);
      if(TYPES.some(t=>POLICIES[t].enabled(settingsSnapshot)))await runAutomatic(ctx,targets,settingsSnapshot);
    });
  }

  function highlightSignal(node){node.classList?.add('cmm51-highlight');highlighted.add(node);}
  function clearHighlights(){for(const el of highlighted)el.classList?.remove('cmm51-highlight');highlighted.clear();}
  // DP08: a new completion signal, not a successful API comparison, triggers a notice.
  function notifyUpdate(ctx){
    if(!current(ctx)||!memory.settings.noticeEnabled)return;
    if(!noticeFor(ctx.room))storeNotice(ctx.room,true);
    renderNotice();
  }
  // Presentation is independent of API success; opening waits for any queued automatic writes.
  function flushAutoOpen(ctx){
    if(!current(ctx)||ctx.timer||ctx.autoBatches)return;
    const nodes=[...ctx.openSignals];ctx.openSignals.clear();
    if(!nodes.length||!memory.settings.autoOpen)return;
    try{openSummaryFromSignal(ctx,nodes);}catch(err){report(`요약메모리 자동 열기: ${err.message}`);}
  }
  function markSignal(node){
    const ctx=memory.context;if(!ctx||!current(ctx)||observedSignals.has(node))return;
    observedSignals.add(node);
    highlightSignal(node);
    try{notifyUpdate(ctx);}catch(err){report(`업데이트 알림: ${err.message}`);}
    ctx.signals.add(node);
    if(ctx.timer)return;
    ctx.timer=setTimeout(()=>{
      ctx.timer=0;
      const nodes=[...ctx.signals];ctx.signals.clear();
      if(!current(ctx))return;
      const settingsSnapshot={...memory.settings};
      const automatic=TYPES.some(t=>POLICIES[t].enabled(settingsSnapshot));
      if(memory.settings.autoOpen)for(const node of nodes)ctx.openSignals.add(node);
      if(automatic)ctx.autoBatches++;
      enqueue(ctx,async()=>{
        try{await handleSignal(ctx,settingsSnapshot);}
        finally{if(automatic){ctx.autoBatches--;flushAutoOpen(ctx);}}
      });
      // With every automatic mode disabled, there is no deletion to wait for.
      flushAutoOpen(ctx);
    },350);
  }

  function signalAncestor(node){
    let el=node.nodeType===1?node:node.parentElement;
    for(let depth=0;el && el!==document.body && el!==document.documentElement && depth<7;depth++,el=el.parentElement){
      if(el.id?.startsWith('cmm51-'))return null;
      const text=el.textContent||'';
      if(text.length>2000)break;
      if(SIGNAL.test(text)&&/확인하기/.test(text))return el;
    }
    return null;
  }
  function inspectAdded(node,seed=false){
    if(!node||!node.isConnected)return;
    if(node.nodeType===3){
      if(!/업데이트|확인하기/.test(node.nodeValue||''))return;
      const root=signalAncestor(node);
      if(root){if(seed)observedSignals.add(root);else markSignal(root);}
      return;
    }
    if(node.nodeType!==1||node.closest?.('[id^="cmm51-"]'))return;
    if(!/업데이트|확인하기/.test(node.textContent||''))return;
    const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
    let textNode;while((textNode=walker.nextNode()))inspectAdded(textNode,seed);
  }
  function switchRoom(){
    const next=chatId();if(next===memory.chat)return;
    if(memory.context)clearTimeout(memory.context.timer);
    clearHighlights();observedSignals=new WeakSet();
    memory.chat=next;memory.context=next?{room:next,baseline:Object.create(null),timer:0,signals:new Set(),openSignals:new Set(),autoBatches:0}:null;
    inspectAdded(document.body,true);renderNotice();schedulePanel();
    const ctx=memory.context;if(ctx)enqueue(ctx,()=>initializeRoom(ctx));
  }

  function renderNotice(){
    const existing=document.getElementById('cmm51-notice');
    const room=chatId();
    if(!room||!memory.settings.noticeEnabled||!noticeFor(room)){existing?.remove();return;}
    if(existing?.dataset.room===room)return;
    existing?.remove();
    const button=document.createElement('button');button.id='cmm51-notice';
    button.type='button';button.dataset.room=room;button.textContent='요약메모리 업데이트';
    button.addEventListener('click',()=>{
      try{storeNotice(room,false);}catch(err){report(err.message);return;}
      clearHighlights();renderNotice();
    });
    document.body.appendChild(button);
  }

  function findDialog(){
    for(const el of document.querySelectorAll('[role="dialog"],[aria-modal="true"]')){
      if(el.id==='cmm51-settings')continue;
      const txt=el.textContent||'';
      if(/요약\s*메모리/.test(txt)&&/장기\s*기억/.test(txt)&&/단기\s*기억/.test(txt))return el;
    }
    return null;
  }
  // DP09: open from a current completion signal after automatic work settles, even on failure.
  function openSummaryFromSignal(ctx,nodes){
    if(!current(ctx)||findDialog()||!memory.settings.autoOpen)return;
    const exact=el=>el.textContent?.replace(/\s/g,'')==='확인하기';
    for(const node of [...nodes].reverse()){
      if(!node.isConnected||!SIGNAL.test(node.textContent||''))continue;
      const controls=[...node.querySelectorAll('button,a,[role="button"]')].filter(el=>exact(el)&&visible(el)&&!el.matches(':disabled,[aria-disabled="true"]'));
      if(controls.length!==1)continue;
      controls[0].click();return;
    }
    report('요약메모리 자동 열기: 유효한 확인하기 버튼 없음');
  }

  const TAB_LABELS={shortTerm:'단기 기억',relationship:'관계도',goal:'목표',longTerm:'장기 기억'};
  function compact(text){return String(text||'').replace(/\s/g,'');}
  function visible(el){return !!el?.getClientRects().length&&!el.closest('[hidden],[aria-hidden="true"],[inert]')&&getComputedStyle(el).visibility==='visible';}
  function tabFor(dialog,type){
    const label=compact(TAB_LABELS[type]);
    const matches=[...dialog.querySelectorAll('button,[role="tab"]')].filter(el=>{
      if(el.closest('[id^="cmm51-"]')||!visible(el))return false;
      const text=compact(el.textContent),aria=compact(el.getAttribute('aria-label'));
      return text===label||aria===label||text===label+'N'||text==='N'+label;
    });
    const roles=matches.filter(el=>el.getAttribute('role')==='tab');
    return roles.length===1?roles[0]:matches.length===1?matches[0]:null;
  }
  function activeTab(dialog){
    if(!dialog)return '';
    const tabs=Object.keys(TAB_LABELS).map(t=>[t,tabFor(dialog,t)]).filter(([,tab])=>tab);
    const explicit=tabs.filter(([,tab])=>tab.getAttribute('aria-selected')==='true'||tab.getAttribute('data-state')==='active'||tab.getAttribute('aria-pressed')==='true'||tab.getAttribute('data-active')==='true'||tab.classList.contains('active'));
    if(explicit.length)return explicit.length===1?explicit[0][0]:'';
    const linked=tabs.filter(([,tab])=>{const panel=document.getElementById(tab.getAttribute('aria-controls')||'');return panel&&dialog.contains(panel)&&visible(panel);});
    if(linked.length===1)return linked[0][0];
    const styled=tabs.filter(([,tab])=>{const style=getComputedStyle(tab);return style.backgroundColor==='rgb(255, 255, 255)'||style.color==='rgb(0, 0, 0)';});
    return styled.length===1?styled[0][0]:'';
  }
  function button(label,click){
    const btn=document.createElement('button');btn.type='button';btn.textContent=label;
    btn.addEventListener('pointerdown',e=>e.stopPropagation());
    btn.addEventListener('mousedown',e=>e.stopPropagation());
    btn.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();click();});
    return btn;
  }
  // Capture UI evidence before network waits; resolve IDs independently.
  function captureNewEvidence(dialog,type){
    if(activeTab(dialog)!==type)return null;
    const linked=tabFor(dialog,type)?.getAttribute('aria-controls');
    const panel=linked?document.getElementById(linked):null;
    const panels=[...dialog.querySelectorAll('[role="tabpanel"]')].filter(visible);
    const scope=panel&&dialog.contains(panel)&&visible(panel)?panel:panels.length===1?panels[0]:dialog;
    const tabs=Object.keys(TAB_LABELS).map(t=>tabFor(dialog,t)).filter(Boolean);
    const normalize=text=>String(text||'').replace(/\s+/g,' ').trim();
    const badges=[...scope.querySelectorAll('span,div,small,b,strong,i,em')].filter(el=>!el.childElementCount&&normalize(el.textContent)==='N'&&!el.closest('#cmm51-panel,#cmm51-settings,[role="tab"],[role="tablist"],nav')&&visible(el)&&!tabs.some(tab=>tab.contains(el)));
    const textWithoutBadge=(el,badge)=>{
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let text='',part;
      while((part=walker.nextNode()))if(!badge.contains(part))text+=part.nodeValue;
      return normalize(text);
    };
    return badges.map(badge=>{
      const levels=[];
      for(let node=badge.parentElement,depth=0;node&&node!==scope&&node!==dialog&&depth<7;node=node.parentElement,depth++){
        if(badges.filter(b=>node.contains(b)).length!==1)break;
        const elements=[node,...node.querySelectorAll('*')].filter(el=>visible(el)&&!badge.contains(el)&&!el.closest('#cmm51-panel,#cmm51-settings'));
        const headings=elements.filter(el=>el.matches('h1,h2,h3,h4,h5,h6,[role="heading"],[data-summary-title]'));
        const candidates=headings.length?headings:elements;
        levels.push({explicit:headings.length>0,texts:[...new Set(candidates.map(el=>textWithoutBadge(el,badge)).filter(Boolean))]});
        if(headings.length)break;
      }
      return levels;
    });
  }
  function resolveNewEvidence(type,evidence,rows){
    if(!evidence)return [];
    const normalize=text=>String(text||'').replace(/\s+/g,' ').trim();
    const selected=new Set(),titleMap=new Map();
    for(const row of rows){const title=normalize(row.title);if(title){const group=titleMap.get(title)||[];group.push(row);titleMap.set(title,group);}}
    for(const levels of evidence){
      const explicit=levels.find(level=>level.explicit);
      for(const level of explicit?[explicit]:levels){
        if(level.explicit&&level.texts.length!==1)break;
        const matches=new Set(level.texts.flatMap(text=>titleMap.get(text)||[]));
        if(matches.size===1){selected.add(validate([...matches][0],type));break;}
        if(matches.size>1)break;
      }
    }
    if(evidence.length>selected.size)report(`${LABELS[type]} N 표시 ${evidence.length}개 중 ${selected.size}개 식별 · 불명확한 대상은 제외`);
    return rows.filter(row=>selected.has(validate(row,type)));
  }
  async function selectTab(ctx,dialog,type){
    check(ctx);if(findDialog()!==dialog)throw Error('요약메모리 창이 닫힘');
    if(activeTab(dialog)===type)return;
    const tab=tabFor(dialog,type);if(!tab)throw Error(`${TAB_LABELS[type]} 탭 확인 실패`);
    tab.click();
    for(let n=0;n<16;n++){
      await wait(150);check(ctx);
      if(findDialog()!==dialog)throw Error('요약메모리 창이 닫힘');
      if(activeTab(dialog)===type){await wait(500);if(activeTab(dialog)===type)return;}
    }
    throw Error(`${TAB_LABELS[type]} 탭 전환 실패`);
  }
  // DP06: only explicit manual commands may inspect or switch site tabs.
  function manual(all){
    const dialog=findDialog(),ctx=memory.context;
    if(!dialog||!ctx||!current(ctx)){report('요약메모리 창을 열어주세요');return;}
    const active=activeTab(dialog),types=all?TYPES:[active];
    if(!all&&!TYPES.includes(active)){report('현재 탭 확인 실패');return;}
    if(all&&!active)report('현재 탭 확인 실패 · 일괄적용은 계속 진행');
    if(ctx.manualQueued)return;
    ctx.manualQueued=all?'all':'one';
    ensurePanel();
    report(all?'일괄적용 시작':`${LABELS[active]} 처리 시작`);
    enqueue(ctx,async()=>{
      try{await exclusive(ctx,async()=>{
        const settingsSnapshot={...memory.settings};
        // Query per tab after it is selected, not before the potentially slow navigation.
        try{
          for(const type of [...types].sort((a,b)=>Number(b===active)-Number(a===active))){
            try{
              await selectTab(ctx,dialog,type);ownLock(ctx);
              const evidence=captureNewEvidence(dialog,type);
              const rows=await list(ctx.room,type);ownLock(ctx);
              if(findDialog()!==dialog||activeTab(dialog)!==type)throw Error('현재 탭이 변경됨');
              const pending=pendingFor(ctx.room,type);
              for(const item of resolveNewEvidence(type,evidence,rows))pending[validate(item,type)]=signature(item);
              storePending(ctx.room,type,pending);
            }catch(err){if(!current(ctx))throw err;report(`${LABELS[type]} N 표시 미확인: ${err.message} · 저장된 대상만 처리`);}
          }
        ownLock(ctx);
        // Cross-type duplicate check on successful reads; isolate failures.
        const fresh=await snapshots(ctx);ownLock(ctx);
        for(const type of types){
          if(!fresh[type])continue;
          try{
            if(!ctx.baseline[type])ctx.baseline[type]=index(fresh[type],type);
            // Re-read before writes if earlier types took time. No new targets inferred here.
            const rows=await list(ctx.room,type);ownLock(ctx);assertDistinct(type,rows,fresh);
            await executeType(ctx,type,rows,settingsSnapshot);
          }catch(err){if(!current(ctx))throw err;report(`${LABELS[type]}: ${err.message}`);}
        }
        }finally{
          if(active&&current(ctx)&&findDialog()===dialog&&activeTab(dialog)!==active)try{await selectTab(ctx,dialog,active);}catch(err){report(err.message);}
        }
      });}finally{
        ctx.manualQueued=false;
        if(current(ctx))schedulePanel();
      }
    });
  }

  function schedulePanel(){
    if(memory.panelTimer)return;
    memory.panelTimer=setTimeout(()=>{memory.panelTimer=0;ensurePanel();},140);
  }
  function releasePanelHost(){
    const host=memory.panelHost;
    if(!host)return;
    const style=host.element?.style;
    if(style){
      if(host.value){
        if(style.setProperty)style.setProperty('overflow',host.value,host.priority);
        else style.overflow=host.value;
      }else if(style.removeProperty)style.removeProperty('overflow');
      else style.overflow='';
    }
    memory.panelHost=null;
  }
  function attachPanelHost(dialog){
    if(memory.panelHost?.element===dialog)return;
    releasePanelHost();
    const style=dialog.style;
    memory.panelHost={element:dialog,
      value:style.getPropertyValue?.('overflow')||style.overflow||'',
      priority:style.getPropertyPriority?.('overflow')||''};
    // The controls remain descendants of the dialog so outside-click dismissal
    // does not fire, but overflow must be visible for an external side rail.
    if(style.setProperty)style.setProperty('overflow','visible','important');
    else style.overflow='visible';
  }
  function positionPanel(dialog,panel){
    if(!panel)return;
    const rect=typeof dialog.getBoundingClientRect==='function'?dialog.getBoundingClientRect():null;
    const panelWidth=typeof panel.getBoundingClientRect==='function'?
      Math.max(80,panel.getBoundingClientRect().width):80;
    const gap=9;
    let side='right';
    if(rect && typeof window.innerWidth==='number'){
      const rightSpace=window.innerWidth-rect.right;
      const leftSpace=rect.left;
      if(rightSpace>=panelWidth+gap)side='right';
      else if(leftSpace>=panelWidth+gap)side='left';
      else if(rect.top>=110)side='top';
      else if(window.innerHeight-rect.bottom>=110)side='bottom';
      else side='inside';
    }
    panel.style.left=side==='right'?'calc(100% + 9px)':side==='left'?'auto':'auto';
    panel.style.right=side==='left'?'calc(100% + 9px)':(side==='top'||side==='bottom'||side==='inside'?'0':'auto');
    panel.style.top=side==='top'?'-106px':side==='bottom'?'calc(100% + 9px)':side==='inside'?'auto':'66px';
    panel.style.bottom=side==='inside'?'8px':'auto';
    panel.setAttribute?.('data-side',side);
  }
  function ensurePanel(){
    const dialog=findDialog();const existing=document.getElementById('cmm51-panel');
    if(!dialog){existing?.remove();releasePanelHost();return;}
    if(existing?.parentElement!==dialog){
      existing?.remove();
      const box=document.createElement('div');box.id='cmm51-panel';
      box.append(button('일괄적용',()=>manual(true)),button('삭제',()=>manual(false)),button('⚙',openSettings));
      dialog.appendChild(box);
    }
    attachPanelHost(dialog);
    const panel=document.getElementById('cmm51-panel');
    if(!panel)return;
    const type=activeTab(dialog);
    const label=type==='goal'?'대체':'삭제';
    const busy=memory.context?.manualQueued;
    const labels=[busy==='all'?'처리 중':'일괄적용',busy==='one'?'처리 중':label];
    for(let i=0;i<2;i++){
      const control=panel.children[i];
      if(control.disabled!==!!busy)control.disabled=!!busy;
      if(control.textContent!==labels[i])control.textContent=labels[i];
    }
    const show=TYPES.includes(type);
    if(panel.children[1].hidden===show)panel.children[1].hidden=!show;
    positionPanel(dialog,panel);
  }
  const TOGGLES=[
    {id:'short',key:'shortTerm',label:'단기기억 자동삭제',mode:true},
    {id:'relation',key:'relationship',label:'관계도 자동삭제',mode:true},
    {id:'goal',key:'goal',label:'목표 자동대체',mode:true},
    {id:'toggle-notice',key:'noticeEnabled',label:'업데이트 알림'},
    {id:'auto-open',key:'autoOpen',label:'요약메모리 창 자동 열기'}
  ];
  function openSettings(){
    const existing=document.getElementById('cmm51-settings');if(existing){existing.remove();return;}
    const wrap=document.createElement('div');wrap.id='cmm51-settings';
    const toggle=({id,label})=>`<label class="cmm51-toggle"><span>${label}</span><span class="cmm51-switch"><input type="checkbox" role="switch" id="cmm51-${id}"><span class="cmm51-track" aria-hidden="true"></span><span class="cmm51-status" aria-hidden="true"></span></span></label>`;
    wrap.innerHTML=`<div class="cmm51-head"><b>요약메모리 설정</b><button type="button" id="cmm51-close">×</button></div>
      ${TOGGLES.slice(0,3).map(toggle).join('')}
      <label class="cmm51-text">목표 대체 문구<textarea id="cmm51-value" rows="4"></textarea></label>
      ${TOGGLES.slice(3).map(toggle).join('')}
      <div class="cmm51-actions"><button type="button" id="cmm51-save">저장</button></div>
      <pre id="cmm51-log"></pre>`;
    (findDialog()||document.body).appendChild(wrap);
    const initial=settings();
    for(const {id,key,mode} of TOGGLES){
      wrap.querySelector('#cmm51-'+id).checked=mode?initial[key]==='auto':initial[key];
    }
    wrap.querySelector('#cmm51-value').value=initial.goalText;
    wrap.querySelector('#cmm51-log').textContent=memory.log.slice(0,8).join('\n');
    wrap.querySelector('#cmm51-close').onclick=()=>wrap.remove();
    wrap.querySelector('#cmm51-save').onclick=()=>{
      const draft={goalText:wrap.querySelector('#cmm51-value').value};
      for(const {id,key,mode} of TOGGLES){
        const on=wrap.querySelector('#cmm51-'+id).checked;
        draft[key]=mode?(on?'auto':'manual'):on;
      }
      // DP10: merge changed fields into the latest saved settings, not a stale draft.
      const next=settings();
      for(const key of Object.keys(draft))if(draft[key]!==initial[key])next[key]=draft[key];
      if(!save(SETTINGS_KEY,next)){report('설정 저장 실패');return;}
      memory.settings=next;wrap.remove();renderNotice();
    };
  }
  function styles(){
    if(document.getElementById('cmm51-style'))return;
    const el=document.createElement('style');el.id='cmm51-style';
    el.textContent=`
      #cmm51-panel{position:absolute;left:calc(100% + 9px);right:auto;top:66px;z-index:95;display:flex;flex-direction:column;gap:5px;padding:5px;background:#211d29;border:1px solid #484152;border-radius:10px;box-shadow:0 4px 18px #0007}
      #cmm51-panel button{min-width:62px;padding:6px 5px;min-height:29px;background:#342f3c;color:#fff;border:1px solid #594e65;border-radius:7px;cursor:pointer;font:600 11px system-ui}
      #cmm51-panel button:first-child{background:#6540ac;border-color:#7650bd}
      #cmm51-panel button:last-child{font-size:18px}
      #cmm51-panel button[hidden]{display:none}
      #cmm51-settings{position:fixed;right:20px;top:50%;transform:translateY(-50%);z-index:2147483000;width:min(345px,calc(100vw - 28px));max-height:calc(100vh - 28px);overflow:auto;background:#18151d;color:#f5f2f7;border:1px solid #655a6d;border-radius:12px;box-shadow:0 10px 40px #000a;padding:15px;box-sizing:border-box;display:flex;flex-direction:column;gap:12px;font:13px system-ui}
      #cmm51-settings .cmm51-head{display:flex;justify-content:space-between;align-items:center}
      #cmm51-settings label{display:flex;justify-content:space-between;align-items:center;gap:8px}
      #cmm51-settings textarea{background:#29242f;color:#fff;border:1px solid #594c63;border-radius:7px;padding:7px;box-sizing:border-box}
      #cmm51-settings .cmm51-text{flex-direction:column;align-items:stretch}
      #cmm51-settings textarea{width:100%;resize:vertical}
      #cmm51-settings .cmm51-toggle{cursor:pointer;min-height:30px}
      #cmm51-settings .cmm51-switch{position:relative;display:inline-flex;align-items:center;gap:7px;flex-shrink:0}
      #cmm51-settings .cmm51-switch input{position:absolute;opacity:0;width:44px;height:24px;margin:0;cursor:pointer}
      #cmm51-settings .cmm51-track{display:inline-block;position:relative;width:44px;height:24px;border-radius:999px;background:#625b69;pointer-events:none}
      #cmm51-settings .cmm51-track::after{content:'';position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .15s}
      #cmm51-settings .cmm51-switch input:checked + .cmm51-track{background:#32835f}
      #cmm51-settings .cmm51-switch input:checked + .cmm51-track::after{transform:translateX(20px)}
      #cmm51-settings .cmm51-switch input:focus-visible + .cmm51-track{outline:2px solid #c6b2ff;outline-offset:3px}
      #cmm51-settings .cmm51-status{width:26px;font:600 10px system-ui;color:#bcb5c6;pointer-events:none}
      #cmm51-settings .cmm51-status::after{content:'OFF'}
      #cmm51-settings .cmm51-switch input:checked ~ .cmm51-status::after{content:'ON';color:#a1e5c5}
      #cmm51-settings button{cursor:pointer;background:#302b36;border:1px solid #594f62;border-radius:7px;color:#fff;padding:7px 11px}
      #cmm51-settings .cmm51-actions{display:flex;justify-content:flex-end}
      #cmm51-settings pre{margin:0;color:#bcb5c6;max-height:86px;overflow:auto;white-space:pre-wrap;font:11px/1.4 monospace}
      #cmm51-notice{position:fixed;bottom:30px;right:18px;z-index:2147482500;border:1px solid #916fca;border-radius:10px;background:#463167;color:#fff;box-shadow:0 6px 20px #0008;padding:9px 13px;font:600 12px system-ui;cursor:pointer}
      .cmm51-highlight{outline:2px solid #d4a23e!important;outline-offset:2px;border-radius:4px}
      @media(max-width:700px){#cmm51-panel button{min-width:52px;font-size:10px}}
    `;document.head.appendChild(el);
  }

  styles();
  switchRoom();
  const observer=new MutationObserver(mutations=>{
    if(chatId()!==memory.chat)switchRoom();
    let needsPanel=false;
    for(const m of mutations){
      const target=m.target.nodeType===1?m.target:m.target.parentElement;
      if(target?.closest?.('[id^="cmm51-"]'))continue;
      if(m.type==='childList'&&[...m.addedNodes,...m.removedNodes].length&&[...m.addedNodes,...m.removedNodes].every(n=>n.nodeType===1&&n.id?.startsWith('cmm51-')))continue;
      if(m.type==='attributes'){
        if(target?.closest?.('[role="dialog"],[aria-modal="true"]'))needsPanel=true;
        continue;
      }
      // Clear the deduplication mark if a reused notification loses its completion text.
      for(let el=target,n=0;el&&n<7;el=el.parentElement,n++){
        if(observedSignals.has(el)&&(!SIGNAL.test(el.textContent||'')||!/확인하기/.test(el.textContent||''))){
          observedSignals.delete(el);el.classList?.remove('cmm51-highlight');highlighted.delete(el);
        }
      }
      if(m.type==='characterData')inspectAdded(m.target);
      else{
        for(const node of m.addedNodes)inspectAdded(node);
        for(const node of m.removedNodes){
          if(node.nodeType!==1||node.isConnected)continue;
          observedSignals.delete(node);
          for(const el of node.querySelectorAll('*'))observedSignals.delete(el);
        }
        if(target?.closest?.('[role="dialog"],[aria-modal="true"]')||[...m.addedNodes,...m.removedNodes].some(node=>node.nodeType===1&&(node.matches?.('[role="dialog"],[aria-modal="true"]')||node.querySelector?.('[role="dialog"],[aria-modal="true"]'))))needsPanel=true;
      }
    }
    for(const el of highlighted)if(!el.isConnected)highlighted.delete(el);
    if(needsPanel)schedulePanel();
  });
  observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['aria-selected','aria-pressed','data-state','aria-modal','role']});
  window.addEventListener('popstate',switchRoom);
  window.addEventListener('resize',schedulePanel);
  window.addEventListener('storage',event=>{
    if(event.key===SETTINGS_KEY){memory.settings=settings();renderNotice();}
    if(event.key===ROOM_PREFIX+chatId()+':notice'||event.key===ROOM_PREFIX+chatId())renderNotice();
  });
  ensurePanel();
})();
