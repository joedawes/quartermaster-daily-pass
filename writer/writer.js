'use strict';
/* Quartermaster Timed Writer 2.4; resilient automatic cloud uploads and status. */
const $ = id => document.getElementById(id);
const ed = $('editor'), app = $('app');
const uuid=()=>globalThis.crypto?.randomUUID?.()||'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c=>{const v=Math.floor(Math.random()*16);return(c==='x'?v:(v&3|8)).toString(16);});
const now=()=>Date.now();
const words=s=>(String(s||'').trim().match(/\S+/g)||[]).length;
const stamp=t=>new Date(t).toISOString().replace(/[:.]/g,'-');
const fileName=s=>String(s||'Draft').replace(/[^\w .-]/g,'').replace(/\s+/g,'_').slice(0,65)||'Draft';
const copy=x=>JSON.parse(JSON.stringify(x));
const DB_NAME='quartermaster-timed-writer-v1', DB_VERSION=1, EMERGENCY_PREFIX='qm_writer_emergency_v1_';
const CLOUD_CFG_KEY='quartermaster_daily_cloud_v1';
const TIME_2M=120000, TIME_15M=900000, CLOUD_RETRY=60000, DAY=86400000;
let db=null, drafts=[], selectedId=null, selected=null, localRevision=0, savePromise=Promise.resolve(), saveTimer=null, writingDirty=false;
let lastSavedText='', lastSnapshotText=new Map(), lastSnapshotAt=new Map(), lastLongAt=new Map(), lastCloudAt=new Map();
let lastInputAt=0, lastExportAt=now(), lastReminderSnooze=0;
let run=false, rem=1800, tickTimer=null, runUntil=0, sessionEnded=false, sessionStart=null, activeDuration=0, activeSince=0, last=now(), glowTimeout=null;
let sb=null, user=null, cloudBusy=false, cloudError=false, pendingCloud=false, cloudMessage='', loadingDraft=false, availableRemote=[];
let cloudReadOwner=null, cloudDraftStamp=null, cloudVersionIds=null, cloudCheckInFlight=null;
let nextAutoCloudAt=0, lastConfirmedCloudAt=Number(localStorage.getItem('qm_writer_last_cloud_success_v1'))||0;
const tabToken=uuid(), sessionTextKey=id=>EMERGENCY_PREFIX+id+'_'+tabToken;
let localStatus='Starting…';
let noticeTimeout=null;
function notice(msg,important=false){$('hint').textContent=msg;$('hint').classList.add('visible');clearTimeout(noticeTimeout);noticeTimeout=setTimeout(()=>$('hint').classList.remove('visible'),important?13000:6500);}
function downloadBlob(blob,name){const u=URL.createObjectURL(blob),a=document.createElement('a');a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),30000);}
function downloadTxt(text,name){downloadBlob(new Blob([text],{type:'text/plain;charset=utf-8'}),name);lastExportAt=now();$('backupReminder').classList.add('hidden');}
function reqP(r){return new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
function txDone(tx){return new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||Error('Database transaction aborted'));tx.onerror=()=>reject(tx.error||Error('Database transaction failed'));});}
async function openDB(){return new Promise((resolve,reject)=>{const q=indexedDB.open(DB_NAME,DB_VERSION);q.onupgradeneeded=()=>{const d=q.result;
  const a=d.createObjectStore('drafts',{keyPath:'id'});a.createIndex('updatedAt','updatedAt');
  const b=d.createObjectStore('versions',{keyPath:'id'});b.createIndex('draftId','draftId');b.createIndex('createdAt','createdAt');
  const c=d.createObjectStore('sessions',{keyPath:'id'});c.createIndex('draftId','draftId');
};q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error||Error('Could not open the local recovery database'));q.onblocked=()=>reject(Error('Another tab is blocking the recovery database. Close older Writer tabs and try again.'));});}
let dbOpening=null;
function closedDatabaseError(e){return e?.name==='InvalidStateError'||/database connection is closing|connection is closing|database is closed|connection was closed|connection closing|not a valid transaction/i.test(String(e?.message||''));}
async function ensureDB(reopen=false){
 if(reopen&&db){try{db.close();}catch(_){} db=null;}
 if(db)return db;
 if(!dbOpening){dbOpening=openDB().then(conn=>{
   db=conn;
   cloudDraftStamp=null;cloudVersionIds=null; // Recheck recovery after reopening local storage.
   conn.onclose=()=>{if(db===conn){db=null;localStatus='Local storage reconnecting…';showStatus();}};
   conn.onversionchange=()=>{try{conn.close();}catch(_){}if(db===conn)db=null;notice('Another tab changed browser storage. The Writer will reconnect before saving.',true);};
   return conn;
 }).finally(()=>{dbOpening=null;});}
 return dbOpening;
}
// Retry ONLY a transaction that failed because Safari closed its IndexedDB handle.
// A new IndexedDB connection accesses the same persistent database and does not reset any drafts.
async function runTx(table,mode,work){
 for(let attempt=0;attempt<2;attempt++){
  const conn=await ensureDB(attempt>0);
  let tx=null,done=null;
  try{
   tx=conn.transaction(table,mode);
   done=txDone(tx);
   let result;
   try{result=await work(tx.objectStore(table),tx);}catch(err){try{tx.abort();}catch(_){}await done.catch(()=>{});throw err;}
   await done;
   return result;
  }catch(err){if(attempt===1||!closedDatabaseError(err))throw err;}
 }
}
async function all(store){return runTx(store,'readonly',os=>reqP(os.getAll()));}
async function get(store,id){return runTx(store,'readonly',os=>reqP(os.get(id)));}
async function put(store,val){await runTx(store,'readwrite',os=>{os.put(val);return val;});return val;}
async function putMany(store,values){if(!values.length)return;await runTx(store,'readwrite',os=>{for(const x of values)os.put(x);});}
async function delMany(store,keys){if(!keys.length)return;await runTx(store,'readwrite',os=>{for(const k of keys)os.delete(k);});}
function writerText(){return ed.value;}
function showStatus(){const local=$('state'),badge=$('draftStatus');local.textContent=localStatus;let cloud=' · Cloud not connected';
 if(sb&&user){
  if(selected?.cloudConflict)cloud=' · CLOUD CONFLICT';
  else if(!navigator.onLine)cloud=' · Waiting for connection';
  else if(cloudBusy)cloud=' · Cloud backup running';
  else if(cloudError)cloud=' · Cloud backup FAILED';
  else if(/FAILED|reconnecting/i.test(localStatus))cloud=' · Cloud status unconfirmed';
  else if(selected?.cloudPending || selected?.cloudLastText!==ed.value || (selected?.cloudRev??-1)<0)cloud=' · Cloud backup pending';
  else cloud=' · Cloud backup complete';
 }
 badge.textContent=localStatus+cloud;badge.classList.toggle('dangerstatus',/FAIL|CONFLICT|pending|Waiting|unconfirmed|reconnecting/i.test(badge.textContent));
}
function noteError(message){localStatus='SAVE FAILED — export .txt';showStatus();notice(message,true);}
function emergencySave(){if(!selectedId)return false;try{localStorage.setItem(sessionTextKey(selectedId),JSON.stringify({draftId:selectedId,tab:tabToken,text:ed.value,updatedAt:now(),baseRevision:localRevision}));return true;}catch(e){noteError('Emergency browser save failed. Export your text now.');return false;}}
function setEditorText(text){ed.value=text;lastSavedText=text;updateWords();requestAnimationFrame(typewriterScroll);}
function renderDraftSelect(){const picker=$('draftSelect'),old=picker.value;picker.replaceChildren();for(const d of drafts.sort((a,b)=>b.updatedAt-a.updatedAt)){const opt=document.createElement('option');opt.value=d.id;opt.textContent=d.name;picker.add(opt);}picker.value=selectedId||old;}
function updateWords(){const n=words(ed.value),t=targetVal();$('words').textContent=n;$('tl').textContent=t?' / '+t:'';$('prog').style.width=t?Math.min(100,n/t*100)+'%':'0%';}
function targetVal(){return $('target').value==='custom'?Math.max(0,Number($('cTarget').value)||0):Number($('target').value)||0;}
function selectedVersion(){return selectedId?drafts.find(x=>x.id===selectedId):null;}
function emptyDraft(name){return {id:uuid(),name:name||'Untitled draft',text:'',notes:'',revision:0,createdAt:now(),updatedAt:now(),cloudRev:-1,cloudPending:true,cloudConflict:false,cloudLastText:null,cloudLastName:null,cloudLastNotes:null};}
async function addDraft(name,text='',notes=''){const d=emptyDraft(name);d.text=text;d.notes=notes;await put('drafts',d);drafts.push(d);await switchTo(d.id);if(text)await checkpoint('imported',false);return d;}
function saveLocally(){writingDirty=true;lastInputAt=now();localStatus='Saving locally…';showStatus();emergencySave();clearTimeout(saveTimer);saveTimer=setTimeout(()=>flushSave(),200);}
async function flushSave(force=false){clearTimeout(saveTimer);if(!selectedId)return false;
  if(!force&&!writingDirty)return true;
  const id=selectedId,text=ed.value,notes=$('notes').value,name=selected.name;
  // All per-tab saves are serialised. Across tabs, IndexedDB enforces a revision check.
  savePromise=savePromise.catch(()=>{}).then(async()=>{
    const expected=drafts.find(d=>d.id===id)?.revision ?? localRevision;
    return runTx('drafts','readwrite',async store=>{
     const old=await reqP(store.get(id));
     if(!old)throw Error('Draft missing from storage.');
     if(old.revision!==expected)return {conflict:true,old};
     if(old.text===text&&old.notes===notes&&old.name===name)return {saved:old};
     const updated={...old,text,notes,name,updatedAt:now(),revision:old.revision+1,cloudPending:old.cloudPending||text!==old.cloudLastText||name!==old.cloudLastName||notes!==old.cloudLastNotes};
     store.put(updated);return {saved:updated};
    });
  }).then(async result=>{
    if(result.conflict){
      // Never overwrite an edit from a second tab. Preserve this tab as a new draft.
      const fork={...emptyDraft(name+' — recovered tab conflict'),text,notes};
      await put('drafts',fork);drafts.push(fork);
      if(selectedId===id){selected=fork;selectedId=fork.id;localRevision=0;writingDirty=false;lastSavedText=text;$('draftSelect').value=fork.id;renderDraftSelect();}
      await addVersion(fork.id,text,'tab-conflict',true);
      localStatus='Saved locally (conflict copy)';notice('Another tab changed this draft. Your writing was saved as a separate recovered draft. Neither version was overwritten.',true);
      showStatus();return false;
    }
    if(selectedId===id){const v=result.saved;selected=v;localRevision=v.revision;lastSavedText=v.text;writingDirty=(ed.value!==text||$('notes').value!==notes);localStatus='Saved locally';showStatus();}
    const at=drafts.findIndex(x=>x.id===id);if(at>=0)drafts[at]=result.saved;
    return true;
  }).catch(e=>{noteError('Local save failed: '+e.message+' — export .txt now!');return false;});
  return savePromise;
}
async function switchTo(id){
 if(selectedId&&selectedId!==id&&sessionStart){
  if(!confirm('Finish and checkpoint the current writing session before switching drafts?')){$('draftSelect').value=selectedId;return false;}
  await finishSession('draft-switch');clearTimeUp();rem=secs();clk();$('start').textContent='Start';
 }
 if(selectedId && selectedId!==id){const ok=await flushSave(true);if(!ok){notice('Save is not confirmed. Export .txt before switching drafts.',true);return false;}}
 const d=await get('drafts',id);if(!d){notice('Draft not found');return false;}
 loadingDraft=true;selectedId=d.id;selected=d;localRevision=d.revision;writingDirty=false;lastSavedText=d.text;setEditorText(d.text);$('notes').value=d.notes||'';localStatus='Saved locally';renderDraftSelect();showStatus();loadingDraft=false;
 try{localStorage.setItem('qm_writer_active_draft',d.id);}catch(_){}
 try{await checkEmergencies(d);}catch(e){notice('Could not check emergency autosaves: '+e.message,true)}
 return true;
}
async function checkEmergencies(d){let found=0;for(let i=0;i<localStorage.length;i++){
 const k=localStorage.key(i);if(!k?.startsWith(EMERGENCY_PREFIX+d.id+'_'))continue;
 try{const v=JSON.parse(localStorage.getItem(k));if(v?.draftId!==d.id||typeof v.text!=='string'||v.text===d.text)continue;
 const existing=(await versionsFor(d.id)).some(x=>x.text===v.text);if(!existing){await addVersion(d.id,v.text,'emergency-recovery',true);found++;}
 }catch(e){/* an invalid emergency record is left untouched */}
 }if(found)notice('Found '+found+' unsynchronised browser autosave(s). Open Recovery to inspect them before restoring anything.',true);
}
async function versionsFor(id){return (await all('versions')).filter(x=>x.draftId===id).sort((a,b)=>b.createdAt-a.createdAt);}
async function addVersion(draftId,text,kind='automatic',pinned=false){if(typeof text!=='string'||!text.trim())return null;
 const vs=await versionsFor(draftId);const dup=vs.find(v=>v.text===text);
 if(dup){let changed=false;if(pinned&&!dup.pinned){dup.pinned=true;changed=true;}if(['cloud-backup','manual','session-end','deletion-protection','tab-conflict','imported'].includes(kind)&&dup.cloudStatus==='local'){dup.cloudStatus='pending';changed=true;}if(changed)await put('versions',dup);return dup;}
 const v={id:uuid(),draftId,text,words:words(text),createdAt:now(),kind,pinned,cloudStatus:['cloud-backup','manual','session-end','deletion-protection','tab-conflict','imported'].includes(kind)?'pending':'local'};
 await put('versions',v);lastSnapshotText.set(draftId,text);lastSnapshotAt.set(draftId,now());if(kind==='long-term'||kind==='cloud-backup')lastLongAt.set(draftId,now());
 await pruneVersions();return v;
}
async function checkpoint(kind='manual',pin=true){const ok=await flushSave(true);if(!ok||ed.value!==selected?.text){notice('Cannot confirm the current working copy. Export .txt before checkpointing.',true);return false;}
 const v=await addVersion(selectedId,ed.value,kind,pin);if(v)notice(pin?'Protected checkpoint saved locally':'Recovery checkpoint saved locally');
 if(pin){selected.cloudPending=true;await put('drafts',selected);}
 return !!v;
}
function dateKey(t){const d=new Date(t);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');}
function protectedVersionIds(vs,current){const byDraft=new Map();for(const v of vs){if(!byDraft.has(v.draftId))byDraft.set(v.draftId,[]);byDraft.get(v.draftId).push(v);}const keep=new Set();const cutoff=now();
 for(const [draftId,list] of byDraft){list.sort((a,b)=>b.createdAt-a.createdAt);for(const v of list.slice(0,20))keep.add(v.id);
  for(const v of list){if(v.pinned||v.cloudStatus==='pending'||v.createdAt>=cutoff-DAY||(['long-term','cloud-backup'].includes(v.kind)&&v.createdAt>=cutoff-30*DAY))keep.add(v.id);}
  const groups=new Map();for(const v of list){const key=dateKey(v.createdAt);if(v.createdAt<cutoff-7*DAY)continue;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(v);}
  for(const [,day] of groups){day.sort((a,b)=>a.createdAt-b.createdAt);for(const v of [day[0],day[Math.floor(day.length/2)],day[day.length-1]])keep.add(v.id);}
  if(list.length)keep.add(list[0].id);
 }return keep;
}
async function pruneVersions(){const versions=await all('versions'),protectedIds=protectedVersionIds(versions);const remove=versions.filter(v=>!protectedIds.has(v.id)).map(v=>v.id);if(remove.length)await delMany('versions',remove);}
async function scheduledSave(){if(!db||!selectedId)return;const time=now();if(writingDirty)await flushSave(true);
 if(selectedId&&ed.value.trim()){
  const latest=await versionsFor(selectedId);const newest=latest[0];const text=ed.value;
  if((!newest||newest.text!==text)&&time-(lastLongAt.get(selectedId)||0)>=TIME_15M){await addVersion(selectedId,text,'long-term');}
  else if((!newest||newest.text!==text)&&time-(lastSnapshotAt.get(selectedId)||0)>=TIME_2M){await addVersion(selectedId,text,'2-minute');}
 }
 if(time-lastExportAt>TIME_15M&&time>lastReminderSnooze&&ed.value.trim())$('backupReminder').classList.remove('hidden');
}
async function largeDeletion(previous,next){if(previous.length>300&&next.length<previous.length-300&&next.length<previous.length*.75){try{await addVersion(selectedId,previous,'deletion-protection',true);notice('Large deletion detected; previous text was pinned in Recovery.',true);}catch(e){notice('Deletion backup failed. Export .txt immediately.',true)}}}
function onInput(){if(loadingDraft)return;const previous=lastSavedText;const next=ed.value;last=now();app.classList.remove('flash');
 if(previous!==next)void largeDeletion(previous,next);
 saveLocally();updateWords();requestAnimationFrame(typewriterScroll);
}
function clk(){const s=Math.max(0,Math.ceil(rem));$('clock').textContent=String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');}
function secs(){return $('tp').value==='custom'?Math.max(60,(Number($('ct').value)||1)*60):Number($('tp').value);}
function clearTimeUp(){clearTimeout(glowTimeout);glowTimeout=null;document.querySelector('header').classList.remove('time-up');}
function showTimeUp(){clearTimeUp();if(!$('timeUpToggle').checked)return;document.querySelector('header').classList.add('time-up');const duration=$('glowDuration').value;if(duration!=='indefinite')glowTimeout=setTimeout(clearTimeUp,Number(duration)*1000);}
function stopTick(){if(tickTimer)clearInterval(tickTimer);tickTimer=null;run=false;app.classList.remove('flash');}
async function finishSession(reason='complete'){if(!sessionStart)return;
 if(run){activeDuration+=Math.max(0,now()-activeSince);stopTick();}
 const entry={id:uuid(),draftId:selectedId,draftName:selected?.name||'Draft',startedAt:sessionStart,endedAt:now(),durationMs:activeDuration,startWords:sessionStartWords,endWords:words(ed.value),netWords:words(ed.value)-sessionStartWords,reason};
 sessionStart=null;activeDuration=0;await put('sessions',entry);await checkpoint('session-end',false);
 $('sessionSummary').textContent=`Session: ${Math.round(entry.durationMs/60000)} min · ${entry.netWords>=0?'+':''}${entry.netWords} net words · click to dismiss`;$('sessionSummary').classList.remove('hidden');
 pendingCloud=true;void cloudSync();
}
let sessionStartWords=0;
function startTimer(){if(run){activeDuration+=now()-activeSince;stopTick();$('start').textContent='Resume';return;}
 if(rem<=0){clearTimeUp();rem=secs();}
 if(!sessionStart){sessionStart=now();sessionStartWords=words(ed.value);activeDuration=0;void checkpoint('session-start',false);}
 sessionEnded=false;last=now();activeSince=now();runUntil=now()+rem*1000;run=true;$('start').textContent='Pause';app.classList.remove('flash');
 tickTimer=setInterval(()=>{rem=Math.max(0,(runUntil-now())/1000);clk();if(rem<=0){activeDuration+=now()-activeSince;stopTick();sessionEnded=true;$('clock').textContent='DONE';$('start').textContent='Start';showTimeUp();void finishSession('time-up');}},180);
}
function resetTimer(){clearTimeUp();if(run){activeDuration+=now()-activeSince;stopTick();}if(sessionStart)void finishSession('reset');sessionEnded=false;rem=secs();clk();$('start').textContent='Start';}

// ----- Cloud: separate from the Editor's editor_workspace table. -----
function cloudConfig(){let cfg={};try{cfg=JSON.parse(localStorage.getItem(CLOUD_CFG_KEY)||'{}');}catch(_){ }const pub=window.QM_CLOUD_CONFIG||{};return {url:cfg.url||pub.url,key:cfg.key||pub.publishableKey};}
function cloudInfo(message){cloudMessage=message;$('cloudInfo').textContent=message;showStatus();}
function cloudConfirmedInfo(){
 const el=$('cloudLastConfirmed');if(!el)return;
 el.textContent=lastConfirmedCloudAt
   ? 'Last confirmed upload from this browser: '+new Date(lastConfirmedCloudAt).toLocaleString()+' (not necessarily the current draft).'
   : 'No confirmed cloud upload recorded by this browser yet.';
}
function cloudWorkPending(){return writingDirty||pendingCloud||drafts.some(d=>!d.cloudConflict&&(d.cloudPending||d.cloudRev<0));}
// The browser may suspend the app for longer than a timer interval. Calling this
// on return/online/startup catches up, while the cooldown prevents rapid retries.
async function autoCloudIfDue(){
 if(!sb||!user||cloudBusy||!navigator.onLine||now()<nextAutoCloudAt||!cloudWorkPending())return;
 nextAutoCloudAt=now()+CLOUD_RETRY;
 await cloudSync(false);
}
async function initCloud(){const cfg=cloudConfig();if(!cfg.url||!cfg.key){cloudInfo('Configure Supabase from the Editor → Cloud setup first. Then return here.');return;}
 if(!window.supabase?.createClient){cloudInfo('Supabase library unavailable. Local saving and recovery still work.');return;}
 try{sb=window.supabase.createClient(cfg.url,cfg.key,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
 const {data,error}=await sb.auth.getSession();if(error)throw error;user=data.session?.user||null;
 sb.auth.onAuthStateChange((ev,session)=>{user=session?.user||null;setTimeout(()=>{if(user)void checkCloud().then(()=>autoCloudIfDue());else showStatus();},0);});
 if(user){cloudInfo('Signed in as '+user.email+' · checking other devices');await checkCloud();void autoCloudIfDue();}else cloudInfo('Cloud configured, but you are not signed in. Sign in here or in the Editor.');
 }catch(e){cloudInfo('Supabase connection unavailable: '+e.message);}
}
async function updateMeta(id,patch){
 const value=await runTx('drafts','readwrite',async store=>{const v=await reqP(store.get(id));if(v){Object.assign(v,patch);store.put(v);}return v;});
 if(value){const i=drafts.findIndex(d=>d.id===id);if(i>=0)drafts[i]=value;if(id===selectedId){selected=value;localRevision=value.revision;}}
 return value;
}
async function mergeRemoteVersion(v){if(await get('versions',v.id))return false;await put('versions',{id:v.id,draftId:v.draft_id,text:v.content,words:v.words,kind:v.kind,createdAt:Date.parse(v.created_at)||now(),pinned:!!v.pinned,cloudStatus:'complete'});return true;}
// Read-side caches only; uploads, local snapshots and conflict rules are unchanged.
function cloudReadCurrent(owner){return user?.id===owner&&!cloudBusy;}
async function pullRemoteVersions(owner,force){
 // A full check still imports every version in the existing 500-row recovery window.
 // Subsequent checks read IDs only and fetch newly appearing snapshots in small batches.
 if(force||cloudVersionIds===null){
  const vr=await sb.from('writer_versions').select('id,draft_id,content,words,kind,pinned,created_at').eq('user_id',owner).order('created_at',{ascending:false}).order('id',{ascending:false}).limit(500);
  if(vr.error)throw vr.error;if(!cloudReadCurrent(owner))return;
  for(const v of vr.data||[])await mergeRemoteVersion(v);
  cloudVersionIds=new Set((vr.data||[]).map(v=>v.id));
  return;
 }
 const meta=await sb.from('writer_versions').select('id').eq('user_id',owner).order('created_at',{ascending:false}).order('id',{ascending:false}).limit(500);
 if(meta.error)throw meta.error;if(!cloudReadCurrent(owner))return;
 const ids=(meta.data||[]).map(v=>v.id),seen=new Set(ids.filter(id=>cloudVersionIds.has(id))),missing=ids.filter(id=>!seen.has(id));
 for(let i=0;i<missing.length;i+=50){
  const vr=await sb.from('writer_versions').select('id,draft_id,content,words,kind,pinned,created_at').eq('user_id',owner).in('id',missing.slice(i,i+50));
  if(vr.error)throw vr.error;if(!cloudReadCurrent(owner))return;
  for(const v of vr.data||[]){await mergeRemoteVersion(v);seen.add(v.id);}
 }
 // An ID whose body failed to arrive is not marked as fetched.
 cloudVersionIds=seen;
}
async function checkCloud(force=false){
 if(!sb||!user||cloudBusy||!navigator.onLine)return;
 const owner=user.id;
 if(cloudCheckInFlight){
  if(force||cloudReadOwner!==owner){await cloudCheckInFlight;return checkCloud(force);}
  return cloudCheckInFlight;
 }
 if(cloudReadOwner!==owner){cloudReadOwner=owner;cloudDraftStamp=null;cloudVersionIds=null;}
 cloudCheckInFlight=checkCloudOnce(owner,force);
 try{await cloudCheckInFlight;}finally{cloudCheckInFlight=null;}
}
async function checkCloudOnce(owner,force){try{
 const meta=await sb.from('writer_drafts').select('id,revision,updated_at').eq('user_id',owner);
 if(meta.error)throw meta.error;if(!cloudReadCurrent(owner))return;
 const stamp=JSON.stringify((meta.data||[]).map(d=>[d.id,d.revision,d.updated_at]).sort((a,b)=>a[0].localeCompare(b[0])));
 let differences=0,added=0;
 if(force||cloudDraftStamp!==stamp){
 const res=await sb.from('writer_drafts').select('id,name,notes,content,revision,updated_at').eq('user_id',owner).order('updated_at',{ascending:false});if(res.error)throw res.error;if(!cloudReadCurrent(owner))return;
 // Remove only a truly untouched placeholder when actual cloud drafts are available.
 if((res.data||[]).length){
  const blanks=drafts.filter(d=>d.name==='Draft 1'&&d.text===''&&d.revision===0&&d.cloudRev===-1);
  for(const blank of blanks){if((await versionsFor(blank.id)).length|| (await all('sessions')).some(z=>z.draftId===blank.id))continue;
    await delMany('drafts',[blank.id]);drafts=drafts.filter(d=>d.id!==blank.id);if(selectedId===blank.id){selectedId=null;selected=null;}
  }
 }
 for(const remote of res.data||[]){const d=await get('drafts',remote.id);
  if(!d){const incoming={...emptyDraft(remote.name),id:remote.id,text:remote.content,notes:remote.notes||'',revision:0,cloudRev:remote.revision,cloudPending:false,cloudConflict:false,cloudLastText:remote.content,cloudLastName:remote.name,cloudLastNotes:remote.notes||'',updatedAt:Date.parse(remote.updated_at)||now()};await put('drafts',incoming);drafts.push(incoming);added++;continue;}
  if(remote.content===d.text){
   if(d.cloudPending&&d.cloudRev===remote.revision&&d.cloudLastText===remote.content)continue;
   if(d.cloudRev!==remote.revision||d.cloudPending||d.cloudConflict){
     await updateMeta(d.id,{cloudRev:remote.revision,cloudLastText:remote.content,cloudLastName:remote.name,cloudLastNotes:remote.notes||'',name:remote.name,notes:remote.notes||'',cloudConflict:false,cloudPending:false});
     if(selectedId===d.id&&!writingDirty)$('notes').value=remote.notes||'';
   }
   continue;
  }
  if(d.cloudRev===remote.revision&&d.cloudLastText===remote.content){continue;} // local has legitimate unuploaded edits
  // Explicitly preserve remote text without replacing the local draft.
  await addVersion(d.id,remote.content,'cloud-remote',true);await updateMeta(d.id,{cloudConflict:true});differences++;
  }
 cloudDraftStamp=stamp;
 }
 if(!cloudReadCurrent(owner))return;
 await pullRemoteVersions(owner,force);
 if(!cloudReadCurrent(owner))return;
 const sr=await sb.from('writer_sessions').select('id,draft_id,draft_name,started_at,ended_at,duration_ms,start_words,end_words,net_words,reason').eq('user_id',owner).order('started_at',{ascending:false}).limit(500);
 if(!cloudReadCurrent(owner))return;
 if(!sr.error){for(const x of sr.data||[]){if(!(await get('sessions',x.id)))await put('sessions',{id:x.id,draftId:x.draft_id,draftName:x.draft_name,startedAt:x.started_at,endedAt:x.ended_at,durationMs:x.duration_ms,startWords:x.start_words,endWords:x.end_words,netWords:x.net_words,reason:x.reason,cloudStatus:'complete'});}}
 if(!selectedId&&drafts.length)await switchTo(drafts[0].id);
 renderDraftSelect();if(differences)cloudInfo(`${differences} cloud/local difference(s): neither version was overwritten. Open Recovery to inspect cloud copies; cloud uploads are blocked for affected drafts.`);
 else if(drafts.some(d=>d.cloudConflict)&&/cloud\/local difference|Cloud conflict detected|Cloud backup incomplete:/.test(cloudMessage))showStatus();
 else if(added||!cloudMessage||!/Cloud backup complete:|Cloud backup incomplete:|Backup failed;|Cloud conflict detected/.test(cloudMessage))cloudInfo(`${added?'Imported '+added+' draft(s) from cloud. ':''}Connected as ${user.email}. Local writing remains independent until backed up.`);
 else showStatus(); // A routine check must not hide the last confirmed backup or failure.
 }catch(e){if(closedDatabaseError(e))localStatus='Local storage reconnecting…';cloudInfo('Cloud check failed: '+e.message+' — local storage will retry on the next check.');}
}
async function cloudSync(force=false){if(!sb||!user||cloudBusy)return;if(!navigator.onLine){cloudInfo('Waiting for connection. Locally saved drafts and backups remain available.');return;}
 if(!(await flushSave(true))){cloudError=true;nextAutoCloudAt=now()+CLOUD_RETRY;cloudInfo('Cloud backup stopped: local save was not confirmed. Export .txt before retrying.');return;}cloudBusy=true;showStatus();let uploaded=0,conflicts=0;
 try{const list=await all('drafts');for(const draft of list){if(draft.cloudConflict)continue;
  if(!draft.cloudPending&&draft.cloudRev>=0&&!force)continue;
  let snapshots=(await versionsFor(draft.id)).filter(v=>v.cloudStatus==='pending'&&['cloud-backup','manual','session-end','deletion-protection','tab-conflict','imported'].includes(v.kind)).sort((a,b)=>a.createdAt-b.createdAt);
  if(!snapshots.length&&draft.text!==draft.cloudLastText){let v=await addVersion(draft.id,draft.text,'cloud-backup');
    if(!v){v={id:uuid(),draftId:draft.id,text:draft.text,words:0,kind:'cloud-backup',createdAt:now(),pinned:false,cloudStatus:'pending'};await put('versions',v);}
    if(v.cloudStatus==='pending')snapshots.push(v);
  }
  if(snapshots.length&&snapshots[snapshots.length-1].text!==draft.text){const v=await addVersion(draft.id,draft.text,'cloud-backup');if(v?.cloudStatus==='pending'&&!snapshots.some(s=>s.id===v.id))snapshots.push(v);}
  // Metadata-only updates use a compare-and-swap without creating a duplicate text snapshot.
  if(!snapshots.length)snapshots=[{id:null,text:draft.text,words:words(draft.text),kind:'metadata',pinned:false,createdAt:now(),cloudStatus:'metadata'}];
  let rev=draft.cloudRev??-1;let failed=false;
  for(const v of snapshots){const {data,error}=await sb.rpc('writer_commit_draft',{p_id:draft.id,p_expected:rev,p_name:draft.name,p_notes:draft.notes||'',p_content:v.text,p_version_id:v.id,p_kind:v.kind,p_words:v.words,p_pinned:v.pinned,p_created_at:new Date(v.createdAt).toISOString()});
   if(error){if((error.message||'').includes('WRITER_REVISION_CONFLICT')){await updateMeta(draft.id,{cloudConflict:true});cloudInfo('Cloud conflict detected. No cloud draft was overwritten. Inspect Recovery, then use “Save conflict as new draft” if needed.');conflicts++;failed=true;break;}throw error;}
   rev=Number(data);if(v.id){v.cloudStatus='complete';await put('versions',v);uploaded++;}
  }
  if(!failed){const live=await get('drafts',draft.id);const same=live&&live.text===(snapshots.length?snapshots[snapshots.length-1].text:draft.text);
   await updateMeta(draft.id,{cloudRev:rev,cloudLastText:same?live.text:(snapshots.length?snapshots[snapshots.length-1].text:draft.text),cloudLastName:draft.name,cloudLastNotes:draft.notes||'',cloudPending:!same,cloudConflict:false});lastCloudAt.set(draft.id,now());
  }
 }
 const sessions=(await all('sessions')).filter(s=>s.cloudStatus!=='complete');
 for(const s of sessions){const {error}=await sb.from('writer_sessions').upsert({id:s.id,draft_id:s.draftId,user_id:user.id,draft_name:s.draftName,started_at:s.startedAt,ended_at:s.endedAt,duration_ms:s.durationMs,start_words:s.startWords,end_words:s.endWords,net_words:s.netWords,reason:s.reason},{onConflict:'id',ignoreDuplicates:true});if(error)throw error;s.cloudStatus='complete';await put('sessions',s);}
 cloudError=conflicts>0;nextAutoCloudAt=now()+(conflicts?CLOUD_RETRY:TIME_15M);
 if(!conflicts){pendingCloud=false;lastConfirmedCloudAt=now();try{localStorage.setItem('qm_writer_last_cloud_success_v1',String(lastConfirmedCloudAt));}catch(_){}}
 cloudConfirmedInfo();cloudInfo(conflicts?'Cloud backup incomplete: '+conflicts+' draft conflict(s). Neither side was overwritten. Review Recovery before retrying.':'Cloud backup complete: '+uploaded+' recovery version(s) confirmed by Supabase.');
 }catch(e){cloudError=true;nextAutoCloudAt=now()+CLOUD_RETRY;cloudInfo('Backup failed; writing remains saved locally. '+e.message);notice('CLOUD BACKUP FAILED. Your local draft is still saved; export .txt as additional protection.',true);}
 finally{cloudBusy=false;showStatus();}
}
async function forkConflict(){if(!selected?.cloudConflict){notice('No cloud conflict for this draft.');return;}
 const name=selected.name+' — saved conflict copy';const fork=await addDraft(name,ed.value,$('notes').value);await checkpoint('cloud-conflict-fork',true);cloudInfo('New independent draft created. The original cloud version remains untouched.');void cloudSync(true);return fork;
}

// ----- Recovery (append-only text versions with mutable pin and upload metadata). -----
let chosenVersion=null;
async function recoveryFillDrafts(){const s=$('recoveryDraft');s.replaceChildren();for(const d of drafts){const o=document.createElement('option');o.value=d.id;o.textContent=d.name;s.appendChild(o);}s.value=selectedId;await recoveryFillVersions();}
async function recoveryFillVersions(){const vs=await versionsFor($('recoveryDraft').value),list=$('recoveryVersion');list.replaceChildren();for(const v of vs){const o=document.createElement('option');o.value=v.id;o.textContent=new Date(v.createdAt).toLocaleString()+' · '+v.words+'w · '+v.kind+(v.pinned?' [PINNED]':'');list.appendChild(o);}await recoverySelect();}
async function recoverySelect(){const id=$('recoveryVersion').value;chosenVersion=id?await get('versions',id):null;const v=chosenVersion;const d=await get('drafts',$('recoveryDraft').value);
 $('recoveryText').value=v?.text||'';$('recoveryCompare').value=d?.text||'';$('downloadSnapshot').disabled=!v;$('restoreSnapshot').disabled=!v;
 $('pinVersion').disabled=!v;$('pinVersion').textContent=v?.pinned?'Unpin version':'Pin version';
 $('recoveryMeta').textContent=v?`${new Date(v.createdAt).toLocaleString()} · ${v.words} words · ${v.kind} · ${(d?.text||'')===v.text?'Same as current':'Difference: '+(words(d?.text||'')-v.words)+' net words compared with current'}`:'No recovery snapshots for this draft yet.';
}
async function openRecovery(){await flushSave(true);await recoveryFillDrafts();$('recoveryOverlay').classList.remove('hidden');}
async function safeRestore(){if(!chosenVersion)return;const v=chosenVersion;const d=await get('drafts',v.draftId);if(!d)return;
 if(!confirm(`Restore this ${v.words}-word version into “${d.name}”? The current text will first be preserved as a protected checkpoint.`))return;
 if(selectedId!==v.draftId){if(!(await switchTo(v.draftId)))return;}
 const preserved=ed.value;const base=await addVersion(v.draftId,preserved,'before-restore',true);
 if(preserved.trim()&&!base){notice('Could not protect current text; restoration cancelled. Export .txt instead.',true);return;}
 ed.value=v.text;emergencySave();saveLocally();const ok=await flushSave(true);if(!ok){notice('Restore did not save safely; export the text immediately.',true);return;}
 await addVersion(v.draftId,v.text,'restored',true);$('recoveryOverlay').classList.add('hidden');updateWords();notice('Restored as the current draft. The previous version remains pinned in Recovery.',true);
}
async function exportArchive(){await flushSave(true);await checkpoint('archive-export',true);
 const obj={format:'quartermaster-timed-writer-v1',exportedAt:new Date().toISOString(),drafts:await all('drafts'),versions:await all('versions'),sessions:await all('sessions')};
 downloadBlob(new Blob([JSON.stringify(obj,null,2)],{type:'application/json'}),'Quartermaster Timed Writer RECOVERY '+stamp(now())+'.json');
}
async function importArchive(file){let data;try{data=JSON.parse(await file.text());}catch(_){alert('Could not read this JSON file.');return;}
 if(!confirm('Import recovery data as NEW drafts? Existing drafts and backups will not be overwritten.'))return;
 if(data.format==='timed-writer-recovery-v11'&&Array.isArray(data.snapshots)){
  const snapshots=data.snapshots.filter(x=>typeof x.text==='string'&&Number.isFinite(x.time)&&x.text.length<10000000).sort((a,b)=>a.time-b.time);
  if(!snapshots.length){alert('The v12 recovery archive contains no valid text copies.');return;}
  const draft=await addDraft('Imported Timed Writer v12');
  ed.value=snapshots[snapshots.length-1].text;saveLocally();await flushSave(true);
  for(const x of snapshots){await put('versions',{id:uuid(),draftId:draft.id,text:x.text,words:words(x.text),kind:'v12-imported',createdAt:x.time,pinned:false,cloudStatus:'local'});}
  await checkpoint('imported-v12',true);notice('Imported '+snapshots.length+' v12 recovery versions into a separate draft.');return;
 }
 if(data.format!=='quartermaster-timed-writer-v1'||!Array.isArray(data.drafts)||!Array.isArray(data.versions)){alert('Unrecognised archive format. Import .txt for a manuscript or a Timed Writer recovery JSON archive.');return;}
 const mapping=new Map(),created=[];
 for(const old of data.drafts.slice(0,500)){if(typeof old.name!=='string'||typeof old.text!=='string'||old.text.length>10000000)continue;
  const d=emptyDraft(old.name+' — imported');d.text=old.text;d.notes=typeof old.notes==='string'?old.notes:'';await put('drafts',d);drafts.push(d);mapping.set(old.id,d.id);created.push(d);
 }
 for(const x of data.versions.slice(0,10000)){const draftId=mapping.get(x.draftId);if(!draftId||typeof x.text!=='string'||x.text.length>10000000)continue;
  await put('versions',{id:uuid(),draftId,text:x.text,words:words(x.text),kind:'archive-imported',createdAt:Number(x.createdAt)||now(),pinned:!!x.pinned,cloudStatus:'local'});
 }
 for(const x of (data.sessions||[]).slice(0,5000)){const draftId=mapping.get(x.draftId);if(!draftId)continue;await put('sessions',{...x,id:uuid(),draftId,cloudStatus:'pending'});}
 if(created.length)await switchTo(created[0].id);renderDraftSelect();notice('Imported '+created.length+' drafts, without replacing existing work.');
}
async function importTxt(file){if(!file)return;const text=await file.text();if(!confirm(`Create a NEW draft from ${file.name} (${words(text)} words)? Nothing existing will be overwritten.`))return;await addDraft(file.name.replace(/\.txt$/i,''),text);notice('Imported '+words(text)+' words as a new draft.');}
async function sessionsDisplay(){const rows=(await all('sessions')).sort((a,b)=>b.startedAt-a.startedAt);$('sessionRows').replaceChildren();
 if(!rows.length){$('sessionRows').textContent='No completed writing sessions yet.';}else for(const s of rows){const div=document.createElement('div');div.className='sessionrow';div.textContent=`${s.draftName}: ${s.netWords>=0?'+':''}${s.netWords} net words`;
 const detail=document.createElement('small');detail.textContent=`${new Date(s.startedAt).toLocaleString()} · ${Math.round(s.durationMs/60000)} minutes · ${s.startWords} → ${s.endWords} words · ${s.reason}`;div.append(detail);$('sessionRows').append(div);}
 $('sessionsOverlay').classList.remove('hidden');}


// ----- v12 typewriter-scrolling engine, preserved -----
function typewriterScroll(){
  const position=$('scrollMode').value;if(position==='off')return;
  // Mirror the textarea's actual line wrapping to locate the caret, including wrapped lines.
  let mirror=$('caretMirror');if(!mirror){mirror=document.createElement('div');mirror.id='caretMirror';document.body.appendChild(mirror)}
  const cs=getComputedStyle(ed),props=['font','fontFamily','fontSize','fontWeight','fontStyle','letterSpacing','lineHeight','paddingLeft','paddingRight','paddingTop','borderLeftWidth','borderRightWidth','tabSize','wordSpacing','textTransform','textIndent'];
  props.forEach(k=>mirror.style[k]=cs[k]);mirror.style.width=ed.clientWidth+'px';mirror.style.boxSizing='border-box';
  mirror.textContent='';const before=document.createTextNode(ed.value.slice(0,ed.selectionStart));mirror.appendChild(before);
  const marker=document.createElement('span');marker.textContent='​';mirror.appendChild(marker);
  const after=document.createTextNode(ed.value.slice(ed.selectionStart));mirror.appendChild(after);
  const lineY=marker.offsetTop+parseFloat(cs.lineHeight)/2;
  const wanted=lineY-ed.clientHeight*(Number(position)/100);
  // Extra bottom padding ensures the final line can rise above the bottom edge.
  ed.style.paddingBottom=Math.max(60,Math.round(ed.clientHeight*(1-Number(position)/100)))+'px';
  ed.scrollTop=Math.max(0,wanted);
}
ed.addEventListener('keyup',e=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(e.key))requestAnimationFrame(typewriterScroll)});
window.addEventListener('resize',()=>requestAnimationFrame(typewriterScroll));

// ----- v12 reference/PDF panel, preserved -----
// PDF.js is loaded from a public CDN on first PDF use. No installation required.
let pdfLibPromise=null,pdfDoc=null,pdfScale=1,pdfGeneration=0,pdfRenderBusy=false;
function pdfMessage(msg){$('pdfmessage').textContent=msg;$('pdfmessage').style.display='block'}
function loadPDFLibrary(){
  if(window.pdfjsLib)return Promise.resolve(window.pdfjsLib);
  if(pdfLibPromise)return pdfLibPromise;
  pdfLibPromise=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    script.onload=()=>{if(!window.pdfjsLib){reject(Error('PDF.js not available'));return}
      window.pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      resolve(window.pdfjsLib)};
    script.onerror=()=>reject(Error('Could not load the PDF renderer'));
    document.head.appendChild(script);
  });
  return pdfLibPromise;
}
async function renderPDFFile(file){
  const generation=++pdfGeneration;
  pdfDoc=null;$('pdfpages').replaceChildren();
  pdfMessage('Loading PDF renderer…');
  try{
    const lib=await loadPDFLibrary();
    const bytes=new Uint8Array(await file.arrayBuffer());
    const doc=await lib.getDocument({data:bytes}).promise;
    if(generation!==pdfGeneration)return;
    pdfDoc=doc;pdfScale=1;
    $('pdfcount').textContent=doc.numPages+' pages';
    await renderPDFPages(generation);
  }catch(err){
    if(generation!==pdfGeneration)return;
    pdfMessage('Could not open PDF. The custom viewer needs an internet connection the first time it loads. '+(err.message||''));
  }
}
async function renderPDFPages(generation=pdfGeneration){
  if(!pdfDoc||pdfRenderBusy){if(pdfRenderBusy)pendingPDFRender=true;return}
  pdfRenderBusy=true;pendingPDFRender=false;
  const doc=pdfDoc;
  $('pdfpages').replaceChildren();
  pdfMessage('Rendering pages…');
  const usable=Math.max(120,$('pdfscroll').clientWidth-40);
  try{
    for(let i=1;i<=doc.numPages;i++){
      if(generation!==pdfGeneration||doc!==pdfDoc)return;
      const page=await doc.getPage(i);
      const base=page.getViewport({scale:1});
      const scale=usable/base.width*pdfScale;
      const viewport=page.getViewport({scale});
      const canvas=document.createElement('canvas');
      const ctx=canvas.getContext('2d');
      const ratio=Math.min(window.devicePixelRatio||1,2);
      canvas.width=Math.ceil(viewport.width*ratio);
      canvas.height=Math.ceil(viewport.height*ratio);
      canvas.style.width=Math.ceil(viewport.width)+'px';
      canvas.style.height=Math.ceil(viewport.height)+'px';
      $('pdfpages').appendChild(canvas);
      await page.render({canvasContext:ctx,viewport,transform:ratio!==1?[ratio,0,0,ratio,0,0]:null}).promise;
    }
    $('pdfmessage').style.display='none';
    $('pdfzoom').textContent=Math.round(pdfScale*100)+'%';
  }catch(err){pdfMessage('PDF rendering error: '+err.message)}
  finally{pdfRenderBusy=false;if(pendingPDFRender)renderPDFPages(pdfGeneration)}
}
let pendingPDFRender=false;
$('zoomin').onclick=()=>{pdfScale=Math.min(3,pdfScale*1.2);renderPDFPages()};
$('zoomout').onclick=()=>{pdfScale=Math.max(.4,pdfScale/1.2);renderPDFPages()};
$('zoomfit').onclick=()=>{pdfScale=1;renderPDFPages()};
let resizePDFTimeout;
new ResizeObserver(()=>{if(!pdfDoc)return;clearTimeout(resizePDFTimeout);resizePDFTimeout=setTimeout(()=>renderPDFPages(),350)}).observe($('pdfscroll'));

// Drag the left edge of the reference panel to adjust PDF/notes width.
const resizeHandle=$('refResize'),refPanel=$('ref');
const storedWidth=Number(localStorage.getItem('tw_reference_width'));
if(storedWidth>=230)refPanel.style.width=Math.min(storedWidth,window.innerWidth*.8)+'px';
resizeHandle.addEventListener('pointerdown',e=>{
  if(e.button!==0)return;
  e.preventDefault();
  resizeHandle.setPointerCapture(e.pointerId);
  resizeHandle.classList.add('dragging');document.body.classList.add('resizing');
});
resizeHandle.addEventListener('pointermove',e=>{
  if(!resizeHandle.hasPointerCapture(e.pointerId))return;
  const width=Math.max(230,Math.min(window.innerWidth*.8,window.innerWidth-e.clientX));
  refPanel.style.width=width+'px';
});
function endResize(e){
  if(resizeHandle.hasPointerCapture(e.pointerId))resizeHandle.releasePointerCapture(e.pointerId);
  resizeHandle.classList.remove('dragging');document.body.classList.remove('resizing');
  localStorage.setItem('tw_reference_width',Math.round(refPanel.getBoundingClientRect().width));
}
resizeHandle.addEventListener('pointerup',endResize);
resizeHandle.addEventListener('pointercancel',endResize);

let dragDepth=0;function pdfIn(e){return [...(e.dataTransfer?.items||[])].some(x=>x.kind==='file')}
window.addEventListener('dragenter',e=>{if(!pdfIn(e))return;e.preventDefault();dragDepth++;$('dropzone').classList.add('visible')});
window.addEventListener('dragover',e=>{if(!pdfIn(e))return;e.preventDefault();e.dataTransfer.dropEffect='copy'});
window.addEventListener('dragleave',e=>{if(!pdfIn(e))return;dragDepth=Math.max(0,dragDepth-1);if(!dragDepth)$('dropzone').classList.remove('visible')});
window.addEventListener('drop',e=>{e.preventDefault();dragDepth=0;$('dropzone').classList.remove('visible');const files=[...(e.dataTransfer?.files||[])];if(files.length)loadPdf(files[0])});

/* original fullscreen handler replaced below
$('fullscreen').onclick=async()=>{if(document.fullscreenElement||document.webkitFullscreenElement){try{if(document.exitFullscreen)await document.exitFullscreen();else if(document.webkitExitFullscreen)document.webkitExitFullscreen()}catch(e){}return}try{if(app.requestFullscreen)await app.requestFullscreen();else if(app.webkitRequestFullscreen)app.webkitRequestFullscreen();else throw Error('Unsupported')}catch(e){notice('Safari may not support webpage fullscreen here. Try Control–Command–F to make the Safari window full screen; the toolbar may remain visible.')}};
function fullState(){$('fullscreen').textContent=(document.fullscreenElement||document.webkitFullscreenElement)?'⛶ Exit full screen':'⛶ Full screen'}document.addEventListener('fullscreenchange',fullState);document.addEventListener('webkitfullscreenchange',fullState);



*/

// ----- Keyboard and interface wiring -----
function setSetting(key,value){try{localStorage.setItem('qm_writer_setting_'+key,String(value));}catch(e){notice('Some preferences could not be stored. Your manuscript saves separately.',true);}}
function loadSetting(key,defaultValue){return localStorage.getItem('qm_writer_setting_'+key)??defaultValue;}
async function initialize(){try{await ensureDB();}catch(e){noteError('Browser recovery database unavailable. Do not write here until you can export to .txt. '+e.message);return;}
 drafts=await all('drafts');if(!drafts.length){const d=emptyDraft('Draft 1');await put('drafts',d);drafts.push(d);}
 const id=localStorage.getItem('qm_writer_active_draft');await switchTo(drafts.some(x=>x.id===id)?id:drafts[0].id);
 // Re-establish dedup timestamps from existing history; never rewrite legacy data.
 for(const d of drafts){const versions=await versionsFor(d.id);if(versions.length){lastSnapshotText.set(d.id,versions[0].text);lastSnapshotAt.set(d.id,versions[0].createdAt);lastLongAt.set(d.id,(versions.find(v=>['long-term','cloud-backup'].includes(v.kind))||{createdAt:0}).createdAt);}}
 try{await addVersion(selectedId,ed.value,'startup-baseline',false);}catch(e){notice('Startup recovery copy failed; export .txt now.',true);}
 showStatus();void initCloud();
}
const autosaveInput=()=>onInput();ed.addEventListener('input',autosaveInput);
ed.addEventListener('keydown',()=>{last=now();app.classList.remove('flash');});
$('notes').addEventListener('input',saveLocally);
$('draftSelect').addEventListener('change',async e=>{const id=e.target.value;if(await switchTo(id)){try{localStorage.setItem('qm_writer_active_draft',id);}catch(_){}}else $('draftSelect').value=selectedId;});
$('draftNew').onclick=async()=>{const name=prompt('Name for the new draft:','Untitled draft');if(name===null)return;await addDraft(name.trim()||'Untitled draft');localStorage.setItem('qm_writer_active_draft',selectedId);};
$('draftRename').onclick=async()=>{if(!selected)return;const name=prompt('Rename this draft:',selected.name);if(!name?.trim())return;selected.name=name.trim();saveLocally();await flushSave(true);renderDraftSelect();};
$('draftImport').onclick=()=>$('draftFile').click();$('draftFile').onchange=async e=>{try{await importTxt(e.target.files?.[0]);}catch(error){notice('Import failed: '+error.message,true);}e.target.value='';};
$('checkpoint').onclick=async()=>{try{await checkpoint('manual',true);}catch(e){notice('Checkpoint failed: '+e.message,true);}};
$('save').onclick=()=>downloadTxt(ed.value,fileName(selected?.name)+' '+stamp(now())+'.txt');
$('history').onclick=()=>void openRecovery().catch(e=>noteError('Recovery history could not open: '+e.message));$('state').onclick=()=>void openRecovery().catch(e=>noteError('Recovery history could not open: '+e.message));
$('recoveryDraft').onchange=recoveryFillVersions;$('recoveryVersion').onchange=recoverySelect;
$('closeRecovery').onclick=()=>$('recoveryOverlay').classList.add('hidden');
$('restoreSnapshot').onclick=safeRestore;
$('pinVersion').onclick=async()=>{if(!chosenVersion)return;chosenVersion.pinned=!chosenVersion.pinned;await put('versions',chosenVersion);await recoveryFillVersions();};
$('downloadSnapshot').onclick=()=>{if(chosenVersion)downloadTxt(chosenVersion.text,fileName(drafts.find(x=>x.id===chosenVersion.draftId)?.name)+' BACKUP '+stamp(chosenVersion.createdAt)+'.txt');};
$('downloadCurrent').onclick=()=>$('save').click();
$('exportAll').onclick=exportArchive;
$('importArchive').onchange=async e=>{const file=e.target.files?.[0];if(file)try{await importArchive(file);}catch(error){alert('Archive import failed: '+error.message);}e.target.value='';};
$('sessionsButton').onclick=sessionsDisplay;$('sessionsClose').onclick=()=>$('sessionsOverlay').classList.add('hidden');
$('cloudButton').onclick=()=>{$('cloudOverlay').classList.remove('hidden');$('cloudInfo').textContent=cloudMessage||'Connect through the Editor cloud settings.';cloudConfirmedInfo();};
$('cloudClose').onclick=()=>$('cloudOverlay').classList.add('hidden');
$('backupDirect').onclick=async()=>{
 const button=$('backupDirect');
 if(cloudBusy){notice('Cloud backup is already running.');return;}
 if(!sb||!user){notice('Sign in to Supabase through Cloud before backing up.',true);return;}
 button.disabled=true;button.textContent='☁ Backing up…';
 try{
  await cloudSync(true);
  const ok=!cloudError&&/Cloud backup complete:/.test(cloudMessage)&&selected&&!selected.cloudPending&&selected.cloudLastText===ed.value;
  button.textContent=ok?'✓ Cloud saved':'☁ Retry backup';
  if(ok)notice('Supabase confirmed the current draft backup.');
  else notice('Cloud backup not confirmed. Check the save status; your local work remains available.',true);
 }catch(err){button.textContent='☁ Retry backup';notice('Cloud backup failed: '+err.message,true);}
 finally{button.disabled=false;setTimeout(()=>{if(!button.disabled)button.textContent='☁ Backup now';},4500);}
};
$('cloudNow').onclick=()=>cloudSync(true);$('cloudPull').onclick=()=>checkCloud(true);$('cloudFork').onclick=forkConflict;
$('cloudSignIn').onclick=async()=>{if(!sb){cloudInfo('Connect Supabase in the Editor first.');return;}const email=$('cloudEmail').value.trim();if(!email)return;const {error}=await sb.auth.signInWithOtp({email,options:{emailRedirectTo:location.origin+location.pathname}});cloudInfo(error?'Sign-in email failed: '+error.message:'Check email for the sign-in link. Open it in the browser and return to Timed Writer.');};
$('cloudSignOut').onclick=async()=>{if(sb)await sb.auth.signOut();user=null;cloudInfo('Signed out. Writing still saves locally.');};
$('editorTransfer').onclick=async()=>{
 try{const r=await fetch('../app.js',{cache:'no-store'});const script=await r.text();if(!r.ok||!script.includes('function importWriterTransfer')){
  notice('Editor transfer is not installed yet. Save this draft as .txt and import it manually, or finish the Editor integration.',true);return;
 }}catch(e){notice('Cannot verify Editor transfer support while offline. Export .txt instead.',true);return;}
 if(sessionStart)await finishSession('transferred');if(!(await flushSave(true))){notice('Transfer stopped: local save is not confirmed.',true);return;}
 if(!confirm('Create a NEW Daily Pass Editor chapter from this draft? The original Timed Writer draft will remain unchanged.'))return;
 const transferId=uuid(),body={id:transferId,title:selected.name,text:ed.value,createdAt:now()};
 try{localStorage.setItem('qm_writer_transfer_'+transferId,JSON.stringify(body));}
 catch(e){notice('Could not stage transfer. Export this draft to .txt and import into the Editor instead.',true);return;}
 window.location.href='../?writerTransfer='+encodeURIComponent(transferId);
};
$('start').onclick=startTimer;$('reset').onclick=resetTimer;$('tp').onchange=()=>{$('ct').classList.toggle('hidden',$('tp').value!=='custom');resetTimer();};$('ct').onchange=resetTimer;
$('target').onchange=()=>{$('cTarget').classList.toggle('hidden',$('target').value!=='custom');updateWords();};$('cTarget').oninput=updateWords;
$('timeUpToggle').checked=loadSetting('timeUpGlow','yes')!=='no';$('glowDuration').value=loadSetting('glowDuration','indefinite');
// Stored per-browser; affects completed timer only, not red inactivity pressure flashes.
const savedAlertColor=localStorage.getItem('qm_writer_time_up_color');
if(['subtle','amber','red'].includes(savedAlertColor))$('timeUpColor').value=savedAlertColor;
function applyAlertColor(){document.querySelector('header').dataset.alertColor=$('timeUpColor').value;}
$('timeUpColor').addEventListener('change',()=>{
 localStorage.setItem('qm_writer_time_up_color',$('timeUpColor').value);
 applyAlertColor();
});
applyAlertColor();
$('timeUpToggle').onchange=()=>{setSetting('timeUpGlow',$('timeUpToggle').checked?'yes':'no');if(!$('timeUpToggle').checked)clearTimeUp();};
$('glowDuration').onchange=()=>{setSetting('glowDuration',$('glowDuration').value);if(document.querySelector('header').classList.contains('time-up'))showTimeUp();};
$('clock').title='Click to dismiss time-up alert';$('clock').onclick=clearTimeUp;
$('scrollMode').value=loadSetting('scrollMode','60');
$('pressure').value=loadSetting('pressure','20');$('pressureCustom').value=loadSetting('pressureCustom','25');$('pressureCustom').classList.toggle('hidden',$('pressure').value!=='custom');
$('intensity').value=loadSetting('intensity','medium');app.classList.add($('intensity').value);
$('pressure').onchange=()=>{setSetting('pressure',$('pressure').value);$('pressureCustom').classList.toggle('hidden',$('pressure').value!=='custom');last=now();app.classList.remove('flash');};
$('pressureCustom').onchange=()=>setSetting('pressureCustom',$('pressureCustom').value);
$('intensity').onchange=()=>{app.classList.remove('low','medium','high');app.classList.add($('intensity').value);setSetting('intensity',$('intensity').value);};
$('scrollMode').onchange=()=>{setSetting('scrollMode',$('scrollMode').value);requestAnimationFrame(typewriterScroll);};
$('sessionSummary').onclick=()=>$('sessionSummary').classList.add('hidden');
$('reminderSave').onclick=()=>$('save').click();$('reminderDismiss').onclick=()=>{$('backupReminder').classList.add('hidden');lastReminderSnooze=now()+300000;};
$('rb').onclick=()=>$('ref').classList.toggle('closed');$('cr').onclick=()=>$('ref').classList.add('closed');
$('nt').onclick=()=>{$('notes').style.display='block';$('pdfp').style.display='none';};$('pt').onclick=()=>{$('notes').style.display='none';$('pdfp').style.display='flex';};
$('op').onclick=()=>$('pf').click();
function loadPdf(file){if(!file)return;if(file.type!=='application/pdf'&&!/\.pdf$/i.test(file.name)){notice('Please choose a PDF file.');return;}void renderPDFFile(file);$('notes').style.display='none';$('pdfp').style.display='flex';$('ref').classList.remove('closed');}
$('pf').onchange=e=>loadPdf(e.target.files[0]);
$('fullscreen').onclick=async()=>{try{if(document.fullscreenElement||document.webkitFullscreenElement){if(document.exitFullscreen)await document.exitFullscreen();else if(document.webkitExitFullscreen)document.webkitExitFullscreen();return;}if(app.requestFullscreen)await app.requestFullscreen();else if(app.webkitRequestFullscreen)await app.webkitRequestFullscreen();else throw Error('Not supported');}catch(e){notice('Safari may not support fullscreen on this device. Use the browser fullscreen option instead.');}};
document.addEventListener('fullscreenchange',()=>{$('fullscreen').textContent=document.fullscreenElement?'Exit full screen':'⛶ Full screen';});
window.addEventListener('keydown',e=>{const shortcut=e.metaKey||e.ctrlKey;if(shortcut&&e.key.toLowerCase()==='s'){e.preventDefault();$('save').click();}
 if(shortcut&&e.key==='Enter'){e.preventDefault();startTimer();}if(shortcut&&e.shiftKey&&e.key.toLowerCase()==='r'){e.preventDefault();$('rb').click();}});
window.addEventListener('online',()=>{cloudInfo('Connection restored; checking for unsent writing.');nextAutoCloudAt=0;void checkCloud().then(()=>autoCloudIfDue());});
window.addEventListener('focus',()=>{void ensureDB().then(async()=>{if(user){await checkCloud();await autoCloudIfDue();}}).catch(e=>noteError('Local recovery storage could not reconnect: '+e.message));});
document.addEventListener('visibilitychange',()=>{if(document.hidden){emergencySave();void flushSave(true).then(ok=>{if(ok)return addVersion(selectedId,ed.value,'tab-hidden');}).catch(e=>noteError('Background recovery failed: '+e.message));}else void ensureDB().then(async()=>{if(user){await checkCloud();await autoCloudIfDue();}}).catch(e=>noteError('Local recovery storage could not reconnect: '+e.message));});
window.addEventListener('pagehide',()=>{emergencySave();void flushSave(true);});
// Intentionally never auto-restore from a different tab or from Supabase.
setInterval(()=>{if(run){const p=$('pressure').value;if(p==='off'||!ed.value||now()-last<(p==='custom'?Number($('pressureCustom').value)||25:Number(p))*1000){app.classList.remove('flash');}
 else app.classList.add('flash');}else app.classList.remove('flash');},150);
setInterval(()=>{void scheduledSave().catch(e=>noteError('Scheduled snapshot failed: '+e.message));},10000);
setInterval(()=>{if(user&&!cloudBusy&&!document.hidden)void checkCloud();},45000);
setInterval(()=>{void autoCloudIfDue().catch(e=>{cloudError=true;nextAutoCloudAt=now()+CLOUD_RETRY;cloudInfo('Automatic backup could not start: '+e.message);});},30000);
rem=secs();clk();updateWords();void initialize();
