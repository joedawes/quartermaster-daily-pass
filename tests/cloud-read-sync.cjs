const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const path=require('node:path');
const root=process.argv[2]||path.join(__dirname,'..');
const writer=fs.readFileSync(fs.existsSync(path.join(root,'writer','writer.js'))?path.join(root,'writer','writer.js'):path.join(root,'writer.js'),'utf8');
const editor=fs.readFileSync(path.join(root,'app.js'),'utf8');
const slice=(s,a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
function stubCloud(tables){
 const reads=[];let fail=null,before=null;
 return {reads,tables,failNext:(fn)=>fail=fn,beforeNext:(fn)=>before=fn,from(table){
  let fields,limit,ids,owner,single=false;
  const q={select(f){fields=f;return q},eq(k,v){if(k==='user_id')owner=v;return q},order(){return q},limit(n){limit=n;return q},in(k,v){ids=v;return q},maybeSingle(){single=true;return q},
   then(resolve,reject){try{const entry={table,fields,ids,owner};reads.push(entry);const hook=before;before=null;hook?.(entry);
    if(fail?.(entry)){fail=null;return Promise.resolve({error:Error('test network error')}).then(resolve,reject)}
    let rows=tables[table].filter(r=>r.user_id===owner&&(!ids||ids.includes(r.id))).slice(0,limit).map(r=>Object.fromEntries(fields.split(',').map(f=>[f,structuredClone(r[f])])));
    return Promise.resolve({data:single?(rows[0]||null):rows,error:null}).then(resolve,reject);
   }catch(e){reject(e)}}};return q}};
}
const draft=(id,content,revision=1,owner='u')=>({id,user_id:owner,name:id,notes:'',content,revision,updated_at:'2026-12-28T15:00:00Z'});
const ver=(id,content,owner='u')=>({id,user_id:owner,draft_id:'d1',content,words:3,kind:'manual',pinned:true,created_at:'2026-12-28T15:00:00Z'});
const stores={drafts:new Map(),versions:new Map(),sessions:new Map()};
const cloud=stubCloud({writer_drafts:[draft('d1','first draft')],writer_versions:[ver('v1','first backup'),ver('v2','second backup')],writer_sessions:[]});
const ctx={sb:cloud,user:{id:'u',email:'test'},cloudBusy:false,navigator:{onLine:true},drafts:[],selectedId:null,selected:null,writingDirty:false,cloudMessage:'',localStatus:'',localRevision:0,
 $:()=>({}),now:Date.now,emptyDraft:(name)=>({name,text:'',revision:0,cloudRev:-1}),
 get:async(t,id)=>structuredClone(stores[t].get(id)),put:async(t,v)=>{stores[t].set(v.id,structuredClone(v));return v},
 all:async(t)=>[...stores[t].values()],delMany:async(t,ids)=>ids.forEach(id=>stores[t].delete(id)),versionsFor:async()=>[],
 addVersion:async(id,text,kind,pinned)=>{stores.versions.set('conflict',{id:'conflict',draftId:id,text,kind,pinned})},
 updateMeta:async(id,patch)=>{Object.assign(stores.drafts.get(id),patch);Object.assign(ctx.drafts.find(d=>d.id===id),patch)},
 switchTo:async(id)=>{ctx.selectedId=id;ctx.selected=stores.drafts.get(id)},renderDraftSelect:()=>{},showStatus:()=>{},cloudInfo:s=>ctx.cloudMessage=s,closedDatabaseError:()=>false};
vm.createContext(ctx);
vm.runInContext('let cloudReadOwner=null, cloudDraftStamp=null, cloudVersionIds=null, cloudCheckInFlight=null;\n'+slice(writer,'async function mergeRemoteVersion','async function cloudSync'),ctx);
const check=(force=false)=>vm.runInContext('checkCloud('+force+')',ctx);
const full=(table)=>cloud.reads.filter(r=>r.table===table&&r.fields.split(',').includes('content'));
const test=async()=>{
 await check();assert.equal(stores.drafts.get('d1').text,'first draft');assert.equal(stores.versions.size,2);
 cloud.reads.length=0;await check();assert.equal(full('writer_drafts').length,0);assert.equal(full('writer_versions').length,0);
 cloud.reads.length=0;cloud.tables.writer_versions.unshift(ver('v3','new backup'));
 await check();assert.equal(full('writer_drafts').length,0);assert.deepEqual([...full('writer_versions')[0].ids],['v3']);assert.equal(stores.versions.get('v3').text,'new backup');
 cloud.tables.writer_versions.unshift(ver('v4','retry backup'));cloud.failNext(r=>r.table==='writer_versions'&&r.fields.includes('content'));
 await check();assert(!stores.versions.has('v4'));await check();assert.equal(stores.versions.get('v4').text,'retry backup');
 // Explicit full check recovers an older locally missing record.
 stores.versions.delete('v1');cloud.reads.length=0;await check(true);assert.equal(stores.versions.get('v1').text,'first backup');assert.equal(full('writer_versions').length,1);
 // Concurrent routine checks only run once.
 cloud.reads.length=0;await Promise.all([check(),check(),check()]);assert.equal(cloud.reads.filter(r=>r.table==='writer_drafts').length,1);
 // Preserve both sides when remote revision changes and local writing differs.
 stores.drafts.get('d1').text='local unsent words';cloud.tables.writer_drafts[0]=draft('d1','remote words',2);
 await check();assert.equal(stores.drafts.get('d1').text,'local unsent words');assert.equal(stores.drafts.get('d1').cloudConflict,true);assert.equal(stores.versions.get('conflict').text,'remote words');assert.equal(stores.versions.get('conflict').pinned,true);
 cloud.reads.length=0;ctx.navigator.onLine=false;await check();assert.equal(cloud.reads.length,0);ctx.navigator.onLine=true;
 // Account changes discard read caches.
 ctx.user={id:'u2',email:'test2'};cloud.tables.writer_drafts.push(draft('d2','other draft',1,'u2'));cloud.tables.writer_versions.push(ver('v5','other backup','u2'));
 await check();assert.equal(stores.drafts.get('d2').text,'other draft');assert.equal(stores.versions.get('v5').text,'other backup');
 console.log('Writer: initial import, unchanged reads, incremental versions, retry, manual recovery, concurrent checks, conflict preservation, offline, account change passed.');
 const ws=(revision,txt)=>({user_id:'u',revision,updated_at:'now',document:{chapters:[{text:txt}],theme:'dark'}});
 const ec=stubCloud({editor_workspace:[ws(1,'old')]});
 let rendered=0,dialog=0;
 const ectx={sb:ec,user:{id:'u'},syncing:false,conflictBusy:false,inlineEditing:false,cloudRev:1,dirty:false,state:{chapters:[{text:'old'}]},undoStack:[],
 setCloudMessage:()=>{},persistSyncMeta:()=>{},writeLocal:()=>{},render:()=>rendered++,paintSync:()=>{},syncToCloud:async()=>{},$:()=>({open:false,showModal:()=>dialog++})};
 vm.createContext(ectx);vm.runInContext(slice(editor,'async function fetchCloud','async function syncToCloud'),ectx);
 const pull=(initial=false,meta=true)=>vm.runInContext('pullFromCloud('+initial+','+meta+')',ectx);
 await pull();assert.equal(ec.reads.length,1);assert.equal(ec.reads[0].fields,'revision');assert.equal(rendered,0);
 ec.tables.editor_workspace[0]=ws(2,'remote');await pull();assert.equal(ectx.state.chapters[0].text,'remote');assert.equal(ectx.cloudRev,2);
 ec.reads.length=0;await pull(false,false);assert(ec.reads[0].fields.includes('document'));
 ec.tables.editor_workspace[0]=ws(3,'remote conflict');ectx.dirty=true;ectx.state.chapters[0].text='unsent local';
 await pull();assert.equal(ectx.state.chapters[0].text,'unsent local');assert.equal(dialog,1);assert.equal(ectx.conflictBusy,true);
 ectx.conflictBusy=false;ectx.dirty=false;ectx.cloudRev=3;ectx.state.chapters[0].text='local latest';ec.tables.editor_workspace[0]=ws(4,'remote stale');
 ec.beforeNext(()=>{ectx.cloudRev=5});await pull();assert.equal(ectx.state.chapters[0].text,'local latest');assert.equal(ectx.cloudRev,5);
 ectx.inlineEditing=true;ec.reads.length=0;await pull();assert.equal(ec.reads.length,0);
 console.log('Editor: revision-only reads, changed document, manual full check, local conflict, concurrent revision guard, active edits passed.');
}
test().catch(e=>{console.error(e);process.exitCode=1});
