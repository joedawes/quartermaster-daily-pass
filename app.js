'use strict';
// Quartermaster Daily Pass v1.8. All manuscript edits are user-confirmed.
const STORE = 'quartermaster_daily_pass_v1';
const CLOUD_STORE = 'quartermaster_daily_cloud_v1';
const SYNC_STORE = 'quartermaster_daily_sync_v1';
const blank = () => ({version:1, theme:'dark', activeId:null, chapters:[]});
const $ = id => document.getElementById(id);
const cleanText = s => String(s ?? '').replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
const id = () => crypto.randomUUID ? crypto.randomUUID() : 'id-'+Date.now()+'-'+Math.random().toString(36).slice(2);
const h = s => String(s ?? '').replace(/[&<>"']/g, v => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[v]));
const countWords = t => (t.trim().match(/\S+/g)||[]).length;
const timeString = t => new Date(t).toLocaleString(undefined,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
const clone = x => JSON.parse(JSON.stringify(x));
const download = (name, content, mime='text/plain;charset=utf-8') => {const a=document.createElement('a'),u=URL.createObjectURL(new Blob([content],{type:mime}));a.href=u;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),1500);};
const filename = str => String(str).replace(/[^a-z\d ._-]/gi,'').trim().replace(/\s+/g,'_').slice(0,90)||'Chapter';
const notify = msg => { $('save-status').textContent = msg; };
let state;
let externalEditorChange=false;
try { state=JSON.parse(localStorage.getItem(STORE))||blank(); if(!state||!Array.isArray(state.chapters))state=blank(); }catch(_){state=blank();}
state.theme = state.theme==='light'?'light':'dark';
let homeVisible=true;
let inlineEditing=false, inlineChapterId=null, inlineOriginal='', inlineDirty=false;
const INLINE_RECOVERY_PREFIX='qm_editor_unsaved_inline_v1_';
const recoveryChecked = new Set();
let undoStack=[], selectedSuggestion=null, editingSuggestion=null, noteSelectedText='', syncTimer=null, showingOriginal=false;
let syncMeta; try{syncMeta=JSON.parse(localStorage.getItem(SYNC_STORE))||{};}catch(_){syncMeta={};}
let dirty=!!syncMeta.dirty, cloudRev=syncMeta.revision??null, cloudUserId=syncMeta.userId||null;
let sb=null, user=null, syncing=false, conflictBusy=false;
const configuredCloud=window.QM_CLOUD_CONFIG||{};
let cloudCfg;try{cloudCfg=JSON.parse(localStorage.getItem(CLOUD_STORE))||{};}catch(_){cloudCfg={};}
if(!cloudCfg.url && configuredCloud.url)cloudCfg.url=configuredCloud.url;
if(!cloudCfg.key && configuredCloud.publishableKey)cloudCfg.key=configuredCloud.publishableKey;

function remember(){undoStack.push(clone(state));if(undoStack.length>30)undoStack.shift();}
function writeLocal(markDirty=true){
  if(externalEditorChange){notify('Other Editor tab changed the workspace. Export any unsaved text, then reload before saving.');return;}
  try{localStorage.setItem(STORE,JSON.stringify(state));}catch(e){notify('Local save FAILED — export a backup now');console.error(e);return;}
  if(markDirty){dirty=true;persistSyncMeta();scheduleSync();}
  notify(markDirty && user?'Saved locally · cloud pending':'Saved locally');
  paintSync();
}
function persistSyncMeta(){localStorage.setItem(SYNC_STORE,JSON.stringify({dirty,revision:cloudRev,userId:cloudUserId}));}
function touch(){writeLocal(true);render();}
function current(){return state.chapters.find(c=>c.id===state.activeId)||null;}
function ensureChapter(c){c.suggestions??=[];c.originalText??=c.text||'';c.text??='';}
function addChapter(title,text){if(!allowLeavingInline())return;lastManuscriptOffset=null;$('edit-position-hint').textContent='Tap a passage to choose where editing begins.';homeVisible=false;remember();const c={id:id(),title:title.trim()||`Chapter ${state.chapters.length+1}`,originalText:cleanText(text),text:cleanText(text),suggestions:[],createdAt:Date.now(),updatedAt:Date.now()};state.chapters.push(c);state.activeId=c.id;touch();}
function mutate(fn){const c=current();if(!c)return;remember();fn(c);c.updatedAt=Date.now();touch();}
function switchChapter(chId){if(!allowLeavingInline())return;lastManuscriptOffset=null;$('edit-position-hint').textContent='Tap a passage to choose where editing begins.';homeVisible=false;closeEditor();showingOriginal=false;state.activeId=chId;selectedSuggestion=null;writeLocal(false);render();setTimeout(checkUnfinishedInlineEdit,0);}

function resolveAnchor(s,c){
  const needle=s.original||'';
  if(!needle)return {position:-1,reason:'Note only'};
  if(Number.isInteger(s.position) && s.position>=0 && c.text.slice(s.position,s.position+needle.length)===needle)return {position:s.position};
  let found=[],from=0,p;
  while((p=c.text.indexOf(needle,from))!==-1){found.push(p);if(found.length>100)break;from=p+Math.max(needle.length,1);}
  if(found.length===1)return {position:found[0]};
  if(found.length>1 && Number.isInteger(s.occurrence) && found[s.occurrence]!=null)return {position:found[s.occurrence]};
  return {position:-1,reason:found.length?'Repeated passage — edit the anchor to make it unique':'Passage changed or not found — review manually'};
}
// Revert only when the exact accepted replacement can still be located safely.
// This remains conservative if the user has edited the passage since acceptance.
function resolveRevertAnchor(s,c){
  const value=s.replacement;
  if(typeof value!=='string'||!value.length||value===s.original)return -1;
  if(Number.isInteger(s.position)&&s.position>=0&&c.text.slice(s.position,s.position+value.length)===value)return s.position;
  const first=c.text.indexOf(value);
  return first>=0&&c.text.indexOf(value,first+value.length)===-1?first:-1;
}
// UTF-16 offsets match String.slice and the review anchors. No markup in c.text.
function spans(list,length){
  const valid=Array.isArray(list)?list.filter(p=>Array.isArray(p)&&Number.isInteger(p[0])&&Number.isInteger(p[1])&&p[0]>=0&&p[0]<p[1]&&p[1]<=length):[];
  const out=[];
  for(const [a,b] of valid.sort((x,y)=>x[0]-y[0])){
    const last=out.at(-1);
    if(last&&a<=last[1])last[1]=Math.max(last[1],b);
    else out.push([a,b]);
  }
  return out;
}
function clipped(ranges,start,end){
  return ranges.filter(([a,b])=>a<end&&b>start).map(([a,b])=>[Math.max(a,start)-start,Math.min(b,end)-start]);
}
function formatted(text,ranges,escape=h,open='<i>',close='</i>'){
  let out='',at=0;
  for(const [a,b] of spans(ranges,text.length)){
    out+=escape(text.slice(at,a))+open+escape(text.slice(a,b))+close;at=b;
  }
  return out+escape(text.slice(at));
}
function passage(c,start,end=c.text.length){
  return formatted(c.text.slice(start,end),clipped(spans(c.italics,c.text.length),start,end));
}
// Keep exact shared edges and unchanged italic words inside rewritten passages.
function projectStyle(old,next,ranges,onAmbiguous=()=>{}){
  if(!ranges.length||!next)return [];
  if(old===next)return ranges;
  if(ranges.length===1&&ranges[0][0]===0&&ranges[0][1]===old.length)return [[0,next.length]];
  let left=0,right=0;
  while(left<old.length&&old[left]===next[left])left++;
  while(right<Math.min(old.length,next.length)-left&&old.at(-1-right)===next.at(-1-right))right++;
  const delta=next.length-old.length,out=[];
  for(const [a,b] of ranges){
    const literal=old.slice(a,b),pos=next.indexOf(literal);
    if(b<=left)out.push([a,b]);
    else if(a>=old.length-right)out.push([a+delta,b+delta]);
    else if(pos>=0&&pos===next.lastIndexOf(literal))out.push([pos,pos+literal.length]);
    else if(a<=left&&b>=old.length-right)out.push([a,b+delta]);
    else{
      onAmbiguous();
      if(a<left)out.push([a,left]);
      if(b>old.length-right)out.push([next.length-right,b+delta]);
    }
  }
  return spans(out,next.length);
}
function reviewReplace(c,t,start,revert){
  const old=revert?t.replacement:t.original,next=revert?t.original:t.replacement;
  const end=start+old.length,all=spans(c.italics,c.text.length),inside=clipped(all,start,end);
  if(!revert)t.originalItalics=inside;
  const replacement=revert&&Array.isArray(t.originalItalics)?spans(t.originalItalics,next.length):projectStyle(old,next,inside);
  const shift=(list,n)=>list.map(([a,b])=>[a+n,b+n]);
  const after=shift(clipped(all,end,c.text.length),start+next.length);
  c.text=c.text.slice(0,start)+next+c.text.slice(end);
  c.italics=spans([...clipped(all,0,start),...shift(replacement,start),...after],c.text.length);
  if(revert)delete t.originalItalics;
}
function readEdit(){
  const view=$('manuscript-view'),text=editableText(),ranges=[];
  const walker=document.createTreeWalker(view,NodeFilter.SHOW_TEXT);
  let node,at=0;
  while((node=walker.nextNode())){
    // innerText includes line breaks introduced by contenteditable block elements.
    const value=node.data;if(!value)continue;
    const pos=text.indexOf(value,at);
    if(pos<0)continue;
    at=pos+value.length;
    if(/italic|oblique/.test(getComputedStyle(node.parentElement).fontStyle))ranges.push([pos,at]);
  }
  return {text,italics:spans(ranges,text.length)};
}
function editChanged(snapshot){
  return snapshot.text!==inlineOriginal||JSON.stringify(snapshot.italics)!==JSON.stringify(spans(current().italics,inlineOriginal.length));
}
function italicState(){
  if(!inlineEditing)return;
  const s=getSelection();
  const on=!!s&&$('manuscript-view').contains(s.anchorNode)&&document.queryCommandState('italic');
  for(const id of ['italic','floating-italic'])$(id).setAttribute('aria-pressed',String(on));
}
for(const id of ['italic','floating-italic']){
  $(id).onmousedown=e=>e.preventDefault();
  $(id).onclick=()=>{
    const view=$('manuscript-view'),s=getSelection();
    if(!inlineEditing||!view.contains(s.anchorNode)||!view.contains(s.focusNode)){notify('Select a passage or place the cursor in the manuscript first.');return;}
    view.focus({preventScroll:true});
    document.execCommand('italic');italicState();
  };
}
document.addEventListener('selectionchange',italicState);
$('manuscript-view').addEventListener('keydown',e=>{
  if(inlineEditing&&(e.metaKey||e.ctrlKey)&&!e.altKey&&e.key.toLowerCase()==='i'){
    e.preventDefault();$('italic').click();
  }
});
$('manuscript-view').addEventListener('beforeinput',e=>{
  if(inlineEditing&&e.inputType.startsWith('format')&&e.inputType!=='formatItalic')e.preventDefault();
});
$('manuscript-view').addEventListener('paste',e=>{
  if(!inlineEditing)return;
  e.preventDefault();
  const plain=e.clipboardData?.getData('text/plain');
  if(plain)document.execCommand('insertText',false,cleanText(plain));
});
$('manuscript-view').addEventListener('drop',e=>{if(inlineEditing)e.preventDefault();});
function rtfText(value){
  return value.replace(/[\\{}\n\t]|[^\x20-\x7e]/g,ch=>{
    if(ch==='\n')return '\\par\n';
    if(ch==='\t')return '\\tab ';
    if('\\{}'.includes(ch))return '\\'+ch;
    const n=ch.charCodeAt(0);return '\\u'+(n>32767?n-65536:n)+'?';
  });
}
$('export-rtf').onclick=()=>{
  const c=inlineEditing?readEdit():current();if(!c)return;
  const body=formatted(c.text,c.italics,rtfText,'{\\i ','}');
  download(filename(current().title)+'_Clean.rtf','{\\rtf1\\ansi\\uc1\\deff0{\\fonttbl{\\f0 Georgia;}}\\f0\\fs24 '+body+'}','application/rtf');
};

function highlightedHTML(c){
  const ranges=[];
  const filter=$('review-filter').value;
  for(const s of c.suggestions){if(s.status!=='pending'||!s.original)continue;
    if(['clear','possible','later'].includes(filter) && s.priority!==filter)continue;const a=resolveAnchor(s,c);if(a.position>=0)ranges.push({...a,end:a.position+s.original.length,id:s.id,priority:s.priority});}
  ranges.sort((a,b)=>a.position-b.position||b.end-a.end);
  let cursor=0,output='';
  for(const r of ranges){if(r.position<cursor)continue;output+=passage(c,cursor,r.position);output+=`<mark data-sid="${h(r.id)}" data-kind="${h(r.priority)}" class="${selectedSuggestion===r.id?'selected':''}">${passage(c,r.position,r.end)}</mark>`;cursor=r.end;}
  return output+passage(c,cursor);
}
function renderChapters(){
  const html=state.chapters.map(c=>{ensureChapter(c);const total=c.suggestions.length,done=c.suggestions.filter(s=>s.status!=='pending').length;return `<button class="chapter-tab ${c.id===state.activeId?'current':''}" data-chapter="${h(c.id)}"><span class="chapter-name">${h(c.title)}</span><span class="small-count">${total?`${done}/${total}`:`${countWords(c.text)}w`}</span></button>`;}).join('');
  $('chapter-list').innerHTML=html || '<p class="muted fine" style="padding:0 10px">No chapters yet.</p>';
}
function render(){
  document.body.classList.toggle('at-home',homeVisible);
  document.documentElement.dataset.theme=state.theme;
  renderChapters();
  const c=current();$('home-screen').hidden=!homeVisible;$('empty-state').hidden=homeVisible||!!c;$('chapter-workspace').hidden=homeVisible||!c;
  if(!c)return;
  ensureChapter(c);
  if(document.activeElement!==$('chapter-review-notes')) $('chapter-review-notes').value=c.reviewNotes||'';
  $('chapter-title').textContent=c.title;
  $('chapter-subtitle').textContent='Original kept safely · last worked '+timeString(c.updatedAt);
  $('word-count').textContent=countWords(c.text).toLocaleString()+' words';
  if(!inlineEditing)$('manuscript-view').innerHTML=showingOriginal?h(c.originalText):highlightedHTML(c);
  $('view-original').textContent=showingOriginal?'View working':'View original';
  $('add-selection-note').disabled=showingOriginal||inlineEditing;
  $('edit-text').disabled=showingOriginal||inlineEditing;
  $('edit-selection-fab').hidden=showingOriginal||inlineEditing;
  const done=c.suggestions.filter(s=>s.status!=='pending').length,total=c.suggestions.length;
  $('progress-label').textContent=`${done} / ${total} reviewed`;
  $('progress-fill').style.width=total?(100*done/total)+'%':'0%';
  $('review-count').textContent=total+' note'+(total===1?'':'s');
  renderReviews(c);
  $('undo-btn').disabled=inlineEditing||!undoStack.length;
}
function orderedReviews(c){
  return [...c.suggestions].sort((a,b)=>{
    const pa=resolveAnchor(a,c).position,pb=resolveAnchor(b,c).position;
    return (pa<0?Infinity:pa)-(pb<0?Infinity:pb)||(a.createdAt||0)-(b.createdAt||0);
  });
}
function filteredReviews(c){
  const filter=$('review-filter').value;
  return orderedReviews(c).filter(s=>{
    if(filter==='all')return true;
    if(filter==='pending')return s.status==='pending';
    if(['clear','possible','later'].includes(filter))return s.status==='pending' && s.priority===filter;
    if(filter==='deferred')return s.status==='deferred';
    if(filter==='done')return s.status==='accepted'||s.status==='skipped';
    return true;
  });
}
function renderReviews(c){
  const notes=filteredReviews(c),filter=$('review-filter').value;
  $('review-items').innerHTML=notes.map(s=>{
    const anchor=resolveAnchor(s,c);
    const actionable=s.status==='pending';
    const observation=!!s.original && s.replacement===s.original;
    const tag=s.status==='pending'?s.priority:s.status;
    const canRevert=s.status==='accepted' && s.original && s.replacement!==null && s.replacement!==undefined && resolveRevertAnchor(s,c)>=0;
    return `<article class="review-card ${selectedSuggestion===s.id?'selected':''}" data-card="${h(s.id)}" data-status="${h(s.status)}">
     <div class="review-top"><span class="tagline"><span class="tag ${h(tag)}">${h(tag==='clear'?'Mechanical':tag==='possible'?'Consider':tag==='later'?'Later':tag)}</span><span class="category">${h(s.type||'note')}</span></span><button class="btn tiny ghost" data-action="locate" data-id="${h(s.id)}" aria-label="Locate suggestion in manuscript">↗ Find</button>${s.original&&anchor.position>=0?`<button class="btn tiny ghost" data-action="edit-passage" data-id="${h(s.id)}" title="Edit the anchored manuscript passage directly">Edit passage</button>`:''}</div>
     ${s.original?`<div class="snippet-label">Current / original</div><div class="edit-snippet before">${(anchor.position>=0?passage(c,anchor.position,anchor.position+s.original.length):formatted(s.original,s.originalItalics))}</div>`:''}
     ${s.replacement!==null && s.replacement!==undefined && s.original && !observation?`<div class="snippet-label">Suggested</div><div class="edit-snippet after">${h(s.replacement)||'<em>(delete text)</em>'}</div>`:''}
     ${s.note?`<p class="review-note">${h(s.note)}</p>`:''}
     ${actionable && s.original && anchor.position<0?`<div class="anchor-warning">${h(anchor.reason)}. No automatic replacement.</div>`:''}
     <div class="review-buttons">${actionable?
       `${s.original && s.replacement!==null && s.replacement!==undefined && !observation?`<button class="btn tiny primary" data-action="accept" data-id="${h(s.id)}" ${anchor.position<0?'disabled':''}>Accept</button>`:`<button class="btn tiny primary" data-action="reviewed" data-id="${h(s.id)}">Mark reviewed</button>`}
         <button class="btn tiny outline" data-action="edit" data-id="${h(s.id)}">Edit</button>
         <button class="btn tiny ghost" data-action="skip" data-id="${h(s.id)}">Skip</button>
         ${s.priority==='later'?'':`<button class="btn tiny ghost" data-action="later" data-id="${h(s.id)}">Later</button>`}`:
       `<span class="fine muted">${h(s.status)} —</span>${canRevert?`<button class="btn tiny outline" data-action="revert" data-id="${h(s.id)}" title="Restore the exact original wording">↶ Revert</button>`:`<button class="btn tiny ghost" data-action="reopen" data-id="${h(s.id)}" title="Reopen the note without changing manuscript text">Reopen</button>`}`}
     </div></article>`;
  }).join('') || `<div class="no-notes">${filter==='pending'?'No pending suggestions. Import a review or add your own notes.':'Nothing to show in this filter.'}</div>`;
}
function selectSuggestion(sid){selectedSuggestion=sid;render();const card=document.querySelector(`[data-card="${CSS.escape(sid)}"]`);if(card)card.scrollIntoView({block:'nearest',behavior:'smooth'});const mark=document.querySelector(`mark[data-sid="${CSS.escape(sid)}"]`);if(mark)mark.scrollIntoView({block:'center',behavior:'smooth'});}
function nextReviewIds(c,sid){
  const before=filteredReviews(c).filter(s=>s.status==='pending');
  const idx=before.findIndex(s=>s.id===sid);
  return idx<0?before.map(s=>s.id):[...before.slice(idx+1),...before.slice(0,idx)].map(s=>s.id);
}
function advanceReview(nextIds){
  const c=current();if(!c)return;
  const active=new Set(filteredReviews(c).filter(s=>s.status==='pending').map(s=>s.id));
  const next=nextIds.find(id=>active.has(id));
  selectedSuggestion=null;if(next)selectSuggestion(next);else render();
}
function actOnSuggestion(sid,action){
  if(inlineEditing){notify('Save or cancel manuscript edits before reviewing suggestions.');return;}
  const c=current(),s=c?.suggestions.find(t=>t.id===sid);if(!s)return;
  if(action==='locate'){selectSuggestion(sid);return;}
  if(action==='edit-passage'){const at=resolveAnchor(s,c).position;if(at<0){alert('This passage is no longer an exact match. Locate it manually with Edit text.');return;}selectedSuggestion=sid;render();const mark=document.querySelector(`mark[data-sid="${CSS.escape(sid)}"]`);if(mark)mark.scrollIntoView({block:'center',behavior:'instant'});beginInlineEdit(at);return;}
  if(action==='edit'){openNote(s);return;}
  if(action==='revert'){
    const pos=resolveRevertAnchor(s,c);
    if(pos<0){alert('The accepted wording has changed or cannot be uniquely located. Compare with View original and restore it manually.');return;}
    mutate(ch=>{
      const t=ch.suggestions.find(t=>t.id===sid),at=resolveRevertAnchor(t,ch);
      if(at<0)return;
      reviewReplace(ch,t,at,true);
      t.status='pending';t.position=at;delete t.acceptedAt;
      const delta=t.original.length-t.replacement.length;
      for(const other of ch.suggestions){if(other.id!==sid&&other.status==='pending'&&Number.isInteger(other.position)&&other.position>=at+t.replacement.length)other.position+=delta;}
    });
    return;
  }
  const nextIds=nextReviewIds(c,sid);
  if(action==='accept'){
    if(s.replacement===s.original){alert('This is an observation, not a correction. Use Edit, Skip or Later.');return;}
    const anchor=resolveAnchor(s,c);if(anchor.position<0||s.replacement===null||s.replacement===undefined){alert('This passage cannot be matched safely. Edit the anchor or change the chapter manually.');return;}
    const affected=clipped(spans(c.italics,c.text.length),anchor.position,anchor.position+s.original.length);
    let ambiguous=false;
    projectStyle(s.original,s.replacement,affected,()=>{ambiguous=true;});
    if(ambiguous&&!confirm('This rewrite changes a partly italic passage. Some emphasis may be lost. Accept and check it afterwards, or cancel to edit the passage manually?'))return;
    mutate(ch=>{
      const t=ch.suggestions.find(t=>t.id===sid),pos=resolveAnchor(t,ch).position;
      if(pos<0)return;
      reviewReplace(ch,t,pos,false);
      t.status='accepted';t.acceptedAt=Date.now();
      const delta=t.replacement.length-t.original.length;
      for(const other of ch.suggestions){if(other.id!==sid && other.status==='pending' && Number.isInteger(other.position) && other.position>=pos+t.original.length)other.position+=delta;}
    });
    advanceReview(nextIds);
    return;
  }
  if(action==='reviewed'||action==='skip'||action==='later'||action==='reopen')mutate(ch=>{const t=ch.suggestions.find(t=>t.id===sid);if(action==='reviewed')t.status='accepted';if(action==='skip')t.status='skipped';if(action==='later'){t.priority='later';t.status='deferred';}if(action==='reopen')t.status='pending';});
  if(['skip','later','reviewed'].includes(action))advanceReview(nextIds);
}
function openNote(s=null,fromSelection=''){
  if(!current())return;
  editingSuggestion=s?.id||null;
  $('note-dialog-title').textContent=s?'Edit suggestion':'Add a review note';
  $('note-original').value=s?.original??fromSelection??'';
  $('note-replacement').value=s?.replacement??s?.original??fromSelection??'';
  $('note-explanation').value=s?.note??'';
  $('note-category').value=Array.from($('note-category').options).some(o=>o.value===s?.type)?s.type:'other';
  $('note-priority').value=s?.priority||'possible';
  $('note-dialog').showModal();
}
function saveNote(){
  const original=cleanText($('note-original').value),replacement=cleanText($('note-replacement').value),note=$('note-explanation').value.trim();
  if(!original && !note){alert('Enter an exact passage or a note.');return false;}
  mutate(c=>{
    let s=c.suggestions.find(s=>s.id===editingSuggestion);
    if(!s){s={id:id(),status:'pending',createdAt:Date.now()};c.suggestions.push(s);}
    s.original=original;
    s.replacement=original&&replacement.length?replacement:null; // blank field is a note, not a destructive deletion
    s.note=note;
    s.type=$('note-category').value;s.priority=$('note-priority').value;
    s.position=original && c.text.indexOf(original)>=0?c.text.indexOf(original):-1;
    s.occurrence=null;
  });
  return true;
}
function parseReview(json){
  const data=JSON.parse(json.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''));
  const arr=Array.isArray(data)?data:(data.suggestions||data.edits||data.notes);
  if(!Array.isArray(arr))throw Error('Expected an array named "suggestions" (or "edits") in your JSON.');
  if(arr.length>500)throw Error('Maximum 500 suggestions per import.');
  const c=current();let unmatched=0,seen=new Set(),items=[];
  for(const raw of arr){if(!raw||typeof raw!=='object')continue;
    const original=cleanText(raw.original??raw.find??raw.quote??raw.anchor??'');
    let replacement=raw.replacement??raw.suggested??raw.suggestion;
    replacement=replacement===undefined||replacement===null?null:cleanText(replacement);
    const note=String(raw.note??raw.reason??raw.explanation??raw.description??'').trim();
    if(!original&&!note)continue;
    let priority=String(raw.priority??raw.severity??'possible').toLowerCase();priority=priority.includes('clear')?'clear':priority.includes('later')?'later':'possible';
    const type=String(raw.type??raw.category??'other').slice(0,50);
    const occurrence=Number.isInteger(raw.occurrence)?raw.occurrence:null;
    const key=JSON.stringify([original,replacement,note]);if(seen.has(key))continue;seen.add(key);
    let positions=[],p=-1,start=0;
    if(original){while((p=c.text.indexOf(original,start))!==-1){positions.push(p);start=p+Math.max(original.length,1);if(positions.length>101)break;}if(!positions.length||positions.length>1 && occurrence===null)unmatched++;}
    items.push({id:id(),original,replacement,note,type,priority,status:'pending',position:positions.length===1?positions[0]:(occurrence!==null?positions[occurrence]??-1:-1),occurrence,createdAt:Date.now()});
  }
  return {items,unmatched,chapterTitle:typeof data.chapter_title==='string'?data.chapter_title:null};
}
function importReview(text){
  const parsed=parseReview(text);
  if(parsed.chapterTitle && parsed.chapterTitle.trim().toLowerCase()!==current().title.trim().toLowerCase()){
    if(!confirm(`This review says “${parsed.chapterTitle}”, but your open chapter is “${current().title}”. Import into this chapter anyway?`))
      throw Error('Import cancelled: open the matching chapter, then import again.');
  }
  if(!parsed.items.length)throw Error('No valid suggestions or notes found.');
  mutate(c=>{const existing=new Set(c.suggestions.map(s=>JSON.stringify([s.original,s.replacement,s.note])));for(const s of parsed.items){const k=JSON.stringify([s.original,s.replacement,s.note]);if(!existing.has(k)){c.suggestions.push(s);existing.add(k);}}});
  return parsed;
}
function downloadBackup(){download('Quartermaster_Daily_Pass_Backup_'+new Date().toISOString().slice(0,10)+'.json',JSON.stringify({app:'quartermaster-daily-pass',exportedAt:new Date().toISOString(),state},null,2),'application/json');}
const DEFAULT_EDITORIAL_PROMPT = `You are reviewing a first-draft novel chapter for a personal review app. This request is self-contained; do not rely on earlier chats. Act as a restrained copyeditor and diagnostic reader, not a co-writer. Return review suggestions ONLY, not a rewritten chapter.

PRINCIPLE: Correct what is clearly wrong. Flag what might be wrong. Preserve everything else. A different sentence is not an improvement simply because it sounds smoother.

PROTECT THE AUTHOR'S VOICE:
- Use British English. Retain first-person POV and Toby's deliberately unusual comic voice.
- Do NOT standardise intentional fragments, digressions, comic constructions, or deliberate repetitions for rhythm.
- Do NOT automatically remove recurring commercial vocabulary: value, worth, profit, trade, margins, resources, scarcity. This is how Toby thinks.
- Preserve excessive politeness, self-justifications, strange observations, jokes and character dialogue.
- Do not tighten, shorten, modernise, or rewrite prose merely for elegance. Do not add scenes, dialogue, backstory, canon, solutions, or structural changes. When uncertain, FLAG rather than fix.

THREE PRIORITIES (use these exact JSON values):
- "clear" = MECHANICAL: objectively wrong spelling, grammar, punctuation, spacing, apostrophes, or formatting. Suggest the smallest possible replacement.
- "possible" = CONSIDER: ambiguous wording, *possibly* accidental repetition, or a local clarity issue. Explain the concern briefly; a replacement is optional. Never treat style preferences as errors.
- "later" = LATER: continuity, character, pacing, structure or larger stylistic observations. Flag genuine issues without imposing an arbitrary maximum; avoid repetition, speculation, or a barrage of minor opinions. DO NOT solve or rewrite.
- No quotas. If there is nothing material to flag, return an empty suggestions array.

KNOWN CONSISTENCY POINT: The senior female officer introduced in Chapter 1 is now a COLONEL, not a General. Watch for inconsistent rank references and accidents of global replacement (e.g. "in colonel"). If uncertain, use "possible" or "later"; do not silently rewrite canon.`;
const LOCKED_REVIEW_FORMAT = `STRICT OUTPUT: Return exactly ONE valid JSON object, with no Markdown, code fences, prefatory text or concluding explanation:
{"chapter_title":"{{CHAPTER_TITLE}}","suggestions":[{"original":"EXACT verbatim passage from manuscript (or empty string for a chapter-wide note)","replacement":"minimally changed version, EXACT original for observations, or null for chapter-wide notes","type":"punctuation|grammar|spelling|spacing|clarity|continuity|structure|other","priority":"clear|possible|later","note":"brief specific reason"}]}

MATCHING AND SAFETY:
- Each suggested replacement MUST quote its "original" passage *exactly* as it appears in the manuscript. Preserve whitespace, curly quotes, spelling and case in that original anchor. Prefer the shortest UNIQUE identifying span; enlarge it if repeated. Never invent or paraphrase an anchor.
- For a passage-specific observation without a definite correction, set "replacement" equal to the EXACT "original" passage. For chapter-wide observations without a passage, set "replacement":null. Use "original":"" only for chapter-wide observations with no single meaningful anchor.
- Change only the quoted passage, never adjacent text. Do not combine multiple unrelated edits in one replacement.
- Do not assume that this review is being applied to the newest Scrivener version: suggestions must match the exact provided manuscript. The author will decide what to accept.
- Escape quotation marks, backslashes and line breaks correctly for JSON. Match "chapter_title" exactly.`;
function reviewPrompt(c){
  const editorial=(state.reviewInstructions ?? DEFAULT_EDITORIAL_PROMPT).trim() || DEFAULT_EDITORIAL_PROMPT;
  const notes=(c.reviewNotes||'').trim();
  return `THE QUARTERMASTER — DAILY PASS: CONSERVATIVE FIRST-DRAFT REVIEW

${editorial}

${notes ? 'ADDITIONAL REVIEW NOTES FOR THIS CHAPTER (supplement the rules above; do not override the locked output format):\n'+notes+'\n\n' : ''}${LOCKED_REVIEW_FORMAT.replace('{{CHAPTER_TITLE}}',c.title)}

CHAPTER TITLE: ${c.title}
=== BEGIN MANUSCRIPT ===
${c.text}
=== END MANUSCRIPT ===`;
}

// ---- Cloud sync: private per-user Supabase row with optimistic revision checks. ----
function paintSync(){
  const pill=$('sync-pill');pill.className='pill';
  if(!sb){pill.textContent='Local only';return;}
  if(!user){pill.textContent='Sign in for sync';return;}
  if(conflictBusy){pill.textContent='Sync conflict';pill.classList.add('problem');return;}
  if(dirty||syncing){pill.textContent=syncing?'Syncing…':'Pending sync';pill.classList.add('problem');return;}
  pill.textContent='Cloud synced';pill.classList.add('online');
}
function scheduleSync(){if(!user||conflictBusy)return;clearTimeout(syncTimer);syncTimer=setTimeout(()=>syncToCloud(),1100);}
function setCloudMessage(text){$('cloud-message').textContent=text;}
async function initSupabase(){
  if(!cloudCfg.url||!cloudCfg.key){paintSync();return;}
  if(!window.supabase?.createClient){setCloudMessage('Supabase library unavailable (check internet or content blockers).');paintSync();return;}
  try{
    sb=window.supabase.createClient(cloudCfg.url,cloudCfg.key,{auth:{autoRefreshToken:true,persistSession:true,detectSessionInUrl:true}});
    sb.auth.onAuthStateChange((event,session)=>{
      // Defer database work outside the auth callback to avoid callback deadlocks.
      setTimeout(()=>handleAuth(session?.user||null),0);
    });
    const {data,error}=await sb.auth.getSession();if(error)throw error;
    await handleAuth(data.session?.user||null);
  }catch(e){sb=null;setCloudMessage('Could not connect: '+e.message);}
  paintSync();
}
async function handleAuth(nextUser){
  const was=user?.id||null,now=nextUser?.id||null;
  user=nextUser;$('auth-logged-out').hidden=!!user;$('auth-logged-in').hidden=!user;
  $('cloud-user').textContent=user?'Signed in as '+user.email:'';
  if(!user){paintSync();return;}
  if(was===now&&cloudUserId===now)return;
  if(cloudUserId && cloudUserId!==now){cloudRev=null;dirty=state.chapters.length>0;}
  cloudUserId=now;persistSyncMeta();paintSync();
  try{await pullFromCloud(true);}catch(e){setCloudMessage('Cloud loading failed: '+e.message);paintSync();}
}
async function fetchCloud(){const {data,error}=await sb.from('editor_workspace').select('document,revision,updated_at').eq('user_id',user.id).maybeSingle();if(error)throw error;return data;}
async function pullFromCloud(initial=false,checkRevision=false){
  if(inlineEditing){setCloudMessage('Manuscript editing in progress. Save edits before loading cloud changes.');return;}
  if(!user||syncing||conflictBusy)return;
  const owner=user.id,startingRevision=cloudRev;
  const stillCurrent=()=>user?.id===owner&&!syncing&&!conflictBusy&&cloudRev===startingRevision;
  if(checkRevision&&!initial&&startingRevision!==null){
    const {data,error}=await sb.from('editor_workspace').select('revision').eq('user_id',owner).maybeSingle();
    if(error)throw error;
    if(!stillCurrent()||inlineEditing)return;
    if(data&&data.revision===startingRevision)return;
  }
  const row=await fetchCloud();
  if(!stillCurrent())return;
  if(inlineEditing){setCloudMessage('Editing in progress. Cloud update deferred until you save.');return;}
  if(!row){cloudRev=null;if(state.chapters.length){dirty=true;persistSyncMeta();await syncToCloud();}else{dirty=false;persistSyncMeta();paintSync();}return;}
  if(cloudRev===row.revision && !initial)return;
  if(dirty && state.chapters.length && (cloudRev!==row.revision||initial)){
    conflictBusy=true;paintSync();setCloudMessage('Local and cloud versions both contain work. Choose a version; no changes were overwritten.');if(!$('conflict-dialog').open)$('conflict-dialog').showModal();return;
  }
  if(!row.document || !Array.isArray(row.document.chapters))throw Error('Unexpected cloud document format.');
  state=row.document;state.theme=state.theme==='light'?'light':'dark';
  cloudRev=row.revision;dirty=false;undoStack=[];
  persistSyncMeta();writeLocal(false);render();paintSync();setCloudMessage('Cloud version loaded.');
}
async function syncToCloud(){
  if(inlineEditing)return;
  if(!user||!sb||syncing||conflictBusy||!dirty)return;
  syncing=true;paintSync();
  const snapshot=clone(state),saved=JSON.stringify(snapshot),fromRev=cloudRev;
  try{
    if(fromRev===null){
      const {data,error}=await sb.from('editor_workspace').insert({user_id:user.id,document:snapshot,revision:1}).select('revision').single();
      if(error){if(error.code==='23505'){syncing=false;await pullFromCloud(true);return;}throw error;}
      cloudRev=data.revision;
    }else{
      const {data,error}=await sb.from('editor_workspace').update({document:snapshot,revision:fromRev+1,updated_at:new Date().toISOString()}).eq('user_id',user.id).eq('revision',fromRev).select('revision').maybeSingle();
      if(error)throw error;
      if(!data){syncing=false;conflictBusy=true;paintSync();setCloudMessage('Sync conflict: another device changed the chapter.');$('conflict-dialog').showModal();return;}
      cloudRev=data.revision;
    }
    dirty=JSON.stringify(state)!==saved;
    persistSyncMeta();notify(dirty?'Saved locally · more changes pending':'Saved locally and in cloud');setCloudMessage('Last cloud save: '+new Date().toLocaleTimeString());
  }catch(e){dirty=true;persistSyncMeta();notify('Saved locally · cloud error');setCloudMessage('Sync failed: '+e.message);}
  finally{syncing=false;paintSync();if(dirty&&!conflictBusy)scheduleSync();}
}
async function chooseConflict(which){
  if(!sb||!user)return;
  try{
    const row=await fetchCloud();
    if(which==='cloud'){
      if(!row)throw Error('Cloud copy is missing.');
      state=row.document;cloudRev=row.revision;dirty=false;undoStack=[];persistSyncMeta();writeLocal(false);render();
    }else{
      if(row){const {data,error}=await sb.from('editor_workspace').update({document:state,revision:row.revision+1,updated_at:new Date().toISOString()}).eq('user_id',user.id).eq('revision',row.revision).select('revision').maybeSingle();if(error)throw error;if(!data)throw Error('Cloud changed again — retry after making a backup.');cloudRev=data.revision;}
      else{const {data,error}=await sb.from('editor_workspace').insert({user_id:user.id,document:state,revision:1}).select('revision').single();if(error)throw error;cloudRev=data.revision;}
      dirty=false;persistSyncMeta();
    }
    conflictBusy=false;$('conflict-dialog').close();paintSync();setCloudMessage('Version chosen and synchronised.');
  }catch(e){setCloudMessage('Could not resolve conflict: '+e.message);alert(e.message);}
}

// ---- Bind UI ----
$('new-chapter').onclick=$('empty-new').onclick=()=>{const dialog=$('chapter-dialog');$('chapter-name').value=`Chapter ${state.chapters.length+1}`;$('chapter-initial-text').value='';dialog.showModal();};
$('chapter-form').addEventListener('submit',e=>{e.preventDefault();if(e.submitter?.value==='cancel'){$('chapter-dialog').close();return;}addChapter($('chapter-name').value,$('chapter-initial-text').value);$('chapter-dialog').close();});
$('import-chapter').onclick=$('empty-import').onclick=()=>$('chapter-file').click();
$('chapter-file').onchange=async e=>{const file=e.target.files[0];if(!file)return;try{const text=cleanText(await file.text());addChapter(file.name.replace(/\.(txt|md)$/i,''),text);}catch(err){alert('Import failed: '+err.message);}e.target.value='';};
$('home-btn').onclick=()=>{if(!allowLeavingInline())return;closeEditor();homeVisible=true;render();};
$('home-open').onclick=()=>{homeVisible=false;render();setTimeout(checkUnfinishedInlineEdit,0);};
$('home-import').onclick=()=> $('import-chapter').click();
$('home-new').onclick=()=> $('new-chapter').click();
$('chapter-list').addEventListener('click',e=>{const tab=e.target.closest('[data-chapter]');if(tab)switchChapter(tab.dataset.chapter);});
$('rename-btn').onclick=()=>{const c=current();if(!c)return;const value=prompt('Rename chapter',c.title);if(value&&value.trim())mutate(ch=>ch.title=value.trim());};
$('delete-chapter').onclick=()=>{if(!allowLeavingInline())return;const c=current();if(!c||!confirm(`Delete ${c.title}? This removes its working and original copies from the app. Download a backup first if you want to keep them.`))return;remember();state.chapters=state.chapters.filter(ch=>ch.id!==c.id);state.activeId=state.chapters[0]?.id||null;showingOriginal=false;touch();};
$('view-original').onclick=()=>{if(!allowLeavingInline())return;showingOriginal=!showingOriginal;render();};
$('export-txt').onclick=()=>{const c=current();if(c)download(filename(c.title)+'_Clean.txt',inlineEditing?editableText():c.text);};
$('backup-btn').onclick=downloadBackup;
$('restore-btn').onclick=()=>$('backup-file').click();
$('backup-file').onchange=async e=>{if(!allowLeavingInline()){e.target.value='';return;}try{const data=JSON.parse(await e.target.files[0].text());const incoming=data.state||data;if(!Array.isArray(incoming.chapters))throw Error('Not a valid Daily Pass backup');if(!confirm('Restore this backup? This replaces all chapters in the app. Download your current backup first.'))return;remember();state=incoming;state.version=1;touch();}catch(err){alert('Restore failed: '+err.message);}e.target.value='';};
$('theme-btn').onclick=()=>{state.theme=state.theme==='dark'?'light':'dark';writeLocal(true);render();};
// v1.8: edit the *displayed manuscript itself*, not a separate full-page textarea.
// This keeps the original scroll position, so the selected paragraph never jumps away.
function manuscriptOffsetFromPoint(x,y){
  const view=$('manuscript-view');let node=null,offset=0;
  if(document.caretPositionFromPoint){const caret=document.caretPositionFromPoint(x,y);if(caret){node=caret.offsetNode;offset=caret.offset;}}
  if(!node&&document.caretRangeFromPoint){const caret=document.caretRangeFromPoint(x,y);if(caret){node=caret.startContainer;offset=caret.startOffset;}}
  if(!node||!view.contains(node))return null;
  const range=document.createRange();range.selectNodeContents(view);
  try{range.setEnd(node,offset);}catch(_){return null;}
  return Math.max(0,Math.min(range.toString().length,current()?.text.length??0));
}
let lastManuscriptOffset=null;
function editableText(){
  const view=$('manuscript-view');
  // Preserve literal whitespace unless the browser inserted block line breaks.
  const plain=view.querySelector('div, p, br')===null ? view.textContent : view.innerText;
  return cleanText(plain);
}
function temporaryEditKey(chapterId){return INLINE_RECOVERY_PREFIX+chapterId;}
function stashInlineEdit(){
  if(!inlineEditing||!inlineChapterId)return;
  try{localStorage.setItem(temporaryEditKey(inlineChapterId),JSON.stringify({...readEdit(),savedAt:Date.now()}));}
  catch(err){notify('Unsaved text could not be protected locally — copy or export it now.');}
}
let stashTimer=null;
function setInlineControls(on){
  $('italic').hidden=!on;
  $('edit-text').hidden=on;$('save-inline').hidden=!on;$('cancel-inline').hidden=!on;
  $('inline-edit-actions').hidden=!on;
  $('edit-selection-fab').hidden=on||showingOriginal;
  $('add-selection-note').disabled=on||showingOriginal;
  $('view-original').disabled=on;
  $('undo-btn').disabled=on||!undoStack.length;
  $('review-items').setAttribute('aria-disabled',String(on));
  $('manuscript-view').classList.toggle('editing-inline',on);
  $('edit-position-hint').textContent=on?'Select text and use Italic or ⌘I. Paste inserts plain text.':'Double-click text to edit it directly, or choose Edit text.';
}
function setCaretAtTextOffset(node,offset){
  const selection=window.getSelection(),r=document.createRange();
  const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);let textNode,remaining=offset;
  while((textNode=walker.nextNode())){
    if(remaining<=textNode.length){r.setStart(textNode,remaining);r.collapse(true);selection.removeAllRanges();selection.addRange(r);return;}
    remaining-=textNode.length;
  }
  r.selectNodeContents(node);r.collapse(false);selection.removeAllRanges();selection.addRange(r);
}
function beginInlineEdit(position=null,recoveredText=null,recoveredItalics=[]){
  if(showingOriginal||!current()||inlineEditing)return;
  const view=$('manuscript-view'),savedScroll=view.scrollTop;
  inlineEditing=true;inlineChapterId=current().id;inlineOriginal=current().text;inlineDirty=false;
  view.innerHTML=formatted(recoveredText??inlineOriginal,recoveredText===null?current().italics:recoveredItalics);
  view.contentEditable='true';view.setAttribute('role','textbox');
  view.setAttribute('aria-multiline','true');view.setAttribute('aria-label','Edit manuscript directly');
  setInlineControls(true);view.scrollTop=savedScroll;
  // Do not automatically focus when the toolbar button is used: this prevents
  // the mobile browser from moving the viewport or opening its keyboard.
  if(position!==null){view.focus({preventScroll:true});setCaretAtTextOffset(view,position);view.scrollTop=savedScroll;}
  if(recoveredText!==null&&editChanged(readEdit())){inlineDirty=true;stashInlineEdit();}
}
function finishInlineEdit(save){
  if(!inlineEditing)return;
  const view=$('manuscript-view'),chapterId=inlineChapterId,savedScroll=view.scrollTop;
  const snapshot=readEdit(),next=snapshot.text;
  view.contentEditable='false';view.removeAttribute('role');view.removeAttribute('aria-multiline');view.removeAttribute('aria-label');
  inlineEditing=false;inlineChapterId=null;inlineDirty=false;clearTimeout(stashTimer);
  setInlineControls(false);
  if(save&&editChanged(snapshot)){
    mutate(c=>{c.italics=snapshot.italics;c.text=next;if(next!==inlineOriginal)for(const s of c.suggestions)if(s.status==='pending')s.position=-1;});
    notify('Manuscript edits saved locally · cloud sync pending');
  }else render();
  view.scrollTop=savedScroll;
  try{localStorage.removeItem(temporaryEditKey(chapterId));}catch(_){}
  inlineOriginal='';
}
function allowLeavingInline(){
  if(!inlineEditing)return true;
  if(!editChanged(readEdit())){finishInlineEdit(false);return true;}
  if(!confirm('You have unsaved manuscript edits. Save them before leaving? Press OK to save or Cancel to keep editing.'))return false;
  finishInlineEdit(true);return true;
}
function checkUnfinishedInlineEdit(){
  if(inlineEditing||homeVisible||!current())return;
  const chapterId=current().id;if(recoveryChecked.has(chapterId))return;
  recoveryChecked.add(chapterId);
  try{
    const raw=localStorage.getItem(temporaryEditKey(chapterId));if(!raw)return;
    const saved=JSON.parse(raw);
    if(typeof saved.text!=='string'||(saved.text===current().text&&JSON.stringify(spans(saved.italics,saved.text.length))===JSON.stringify(spans(current().italics,current().text.length)))){localStorage.removeItem(temporaryEditKey(chapterId));return;}
    if(confirm('There is an unfinished manuscript edit from a previous browser session. Open it for review? Nothing will overwrite the saved chapter until you click Save edits.'))beginInlineEdit(null,saved.text,saved.italics);
  }catch(_){}
}
function openTextEditor(){beginInlineEdit(lastManuscriptOffset);}
function closeEditor(){if(inlineEditing)finishInlineEdit(false);}
$('edit-text').onclick=()=>beginInlineEdit();
$('edit-selection-fab').onclick=()=>beginInlineEdit();
$('save-inline').onclick=()=>finishInlineEdit(true);
$('cancel-inline').onclick=()=>{if(inlineDirty&&!confirm('Discard unsaved manuscript edits?'))return;finishInlineEdit(false);};
$('floating-save').onclick=()=>finishInlineEdit(true);
$('floating-cancel').onclick=()=>$('cancel-inline').click();
$('manuscript-view').addEventListener('input',()=>{
  if(!inlineEditing)return;
  inlineDirty=editChanged(readEdit());
  notify(inlineDirty?'Unsaved manuscript edits — Save edits to sync':'No changes to save');
  clearTimeout(stashTimer);stashTimer=setTimeout(stashInlineEdit,250);
});
$('manuscript-view').addEventListener('dblclick',event=>{
  if(inlineEditing||showingOriginal||!matchMedia('(pointer:fine)').matches)return;
  const at=manuscriptOffsetFromPoint(event.clientX,event.clientY);
  beginInlineEdit(at);
});
// Never silently lose work when a browser navigates or refreshes mid-edit.
window.addEventListener('beforeunload',event=>{
  if(inlineEditing&&editChanged(readEdit())){stashInlineEdit();event.preventDefault();event.returnValue='';}
});
window.addEventListener('pagehide',stashInlineEdit);
$('review-filter').onchange=()=>{if(current()){selectedSuggestion=null;render();}};
$('review-items').addEventListener('click',e=>{const btn=e.target.closest('button[data-action]');if(btn)actOnSuggestion(btn.dataset.id,btn.dataset.action);else {const card=e.target.closest('[data-card]');if(card)selectSuggestion(card.dataset.card);}});
$('manuscript-view').addEventListener('click',e=>{const m=e.target.closest('mark[data-sid]');if(m)selectSuggestion(m.dataset.sid);});
$('add-note').onclick=()=>openNote(null,'');
$('add-selection-note').onclick=()=>{const sel=window.getSelection(),text=sel?sel.toString():'';openNote(null,text);};
$('note-form').onsubmit=e=>{e.preventDefault();if(e.submitter?.value==='cancel'){$('note-dialog').close();return;}if(saveNote())$('note-dialog').close();};
$('undo-btn').onclick=()=>{if(!undoStack.length)return;const old=undoStack.pop();state=old;touch();};
$('import-review').onclick=()=>{if(!allowLeavingInline())return;$('review-json').value='';$('review-import-result').textContent='';$('review-dialog').showModal();};
$('review-cancel').onclick=()=>$('review-dialog').close();
$('review-file-btn').onclick=()=>$('review-file').click();
$('review-file').onchange=async e=>{const file=e.target.files[0];if(file)$('review-json').value=await file.text();e.target.value='';};
$('review-confirm').onclick=()=>{try{const r=importReview($('review-json').value);$('review-dialog').close();if(r.unmatched)alert(`${r.items.length} suggestions imported. ${r.unmatched} passage(s) are missing or ambiguous; these require manual attention.`);}catch(e){$('review-import-result').textContent=e.message;}};
$('copy-chapter').onclick=async()=>{try{await navigator.clipboard.writeText(inlineEditing?editableText():current().text);notify('Full working chapter copied');}catch(e){alert('Could not copy text: '+e.message);}};
$('settings-btn').onclick=()=>{$('review-instructions').value=state.reviewInstructions??DEFAULT_EDITORIAL_PROMPT;$('settings-dialog').showModal();};
$('settings-close').onclick=()=>$('settings-dialog').close();
$('settings-save').onclick=()=>{const value=$('review-instructions').value.trim();if(!value){alert('Instructions cannot be empty. Use Reset to Default instead.');return;}remember();state.reviewInstructions=value;touch();$('settings-dialog').close();notify('Review instructions saved · cloud pending');};
$('settings-reset').onclick=()=>{if(!confirm('Restore the original Daily Pass review instructions?'))return;$('review-instructions').value=DEFAULT_EDITORIAL_PROMPT;remember();state.reviewInstructions=DEFAULT_EDITORIAL_PROMPT;touch();notify('Default review instructions restored');};
$('chapter-review-notes').addEventListener('change',()=>{const value=$('chapter-review-notes').value;const ch=current();if(ch&&value!==(ch.reviewNotes||''))mutate(c=>{c.reviewNotes=value;});});
$('copy-prompt').onclick=async()=>{if(!allowLeavingInline())return;try{const notes=$('chapter-review-notes').value;
if(notes!==(current().reviewNotes||''))mutate(c=>{c.reviewNotes=notes;});
await navigator.clipboard.writeText(reviewPrompt(current()));notify('Review instructions and chapter copied to clipboard');}catch(e){alert('Clipboard unavailable. Open this app on HTTPS (GitHub Pages) to use this feature.');}};
$('cloud-btn').onclick=()=>{ $('cloud-url').value=cloudCfg.url||'';$('cloud-key').value=cloudCfg.key||'';$('cloud-dialog').showModal();};
$('cloud-close').onclick=()=>$('cloud-dialog').close();
$('cloud-connect').onclick=async()=>{const url=$('cloud-url').value.trim(),key=$('cloud-key').value.trim();if(!/^https:\/\/[a-z0-9.-]+\.supabase\.co\/?$/i.test(url)||!key){setCloudMessage('Enter a valid Supabase project URL and a publishable/anon key.');return;}cloudCfg={url:url.replace(/\/$/,''),key};localStorage.setItem(CLOUD_STORE,JSON.stringify(cloudCfg));sb=null;user=null;cloudUserId=null;cloudRev=null;dirty=state.chapters.length>0;persistSyncMeta();setCloudMessage('Configuration saved. Connect and sign in.');await initSupabase();};
$('cloud-signin').onclick=async()=>{const email=$('cloud-email').value.trim();if(!sb){setCloudMessage('Save a valid Supabase configuration first.');return;}if(!email){setCloudMessage('Enter your email address.');return;}try{const redirectTo=location.origin+location.pathname;const {error}=await sb.auth.signInWithOtp({email,options:{emailRedirectTo:redirectTo}});if(error)throw error;$('otp-entry').hidden=false;setCloudMessage('Check your email for the six-digit code and enter it here.');}catch(e){setCloudMessage('Sign-in failed: '+e.message);}};
$('cloud-verify').onclick=async()=>{const email=$('cloud-email').value.trim(),token=$('cloud-otp').value.trim();if(!sb||!email||!/^[0-9]{6}$/.test(token)){setCloudMessage('Enter your email and six-digit code.');return;}try{const {error}=await sb.auth.verifyOtp({email,token,type:'email'});if(error)throw error;$('otp-entry').hidden=true;setCloudMessage('Signed in successfully.');}catch(e){setCloudMessage('Code verification failed: '+e.message);}};
$('cloud-signout').onclick=async()=>{if(sb)await sb.auth.signOut();user=null;paintSync();};
$('cloud-sync-now').onclick=async()=>{if(dirty)await syncToCloud();else await pullFromCloud();};
$('conflict-backup').onclick=downloadBackup;
$('conflict-cloud').onclick=()=>chooseConflict('cloud');
$('conflict-local').onclick=()=>chooseConflict('local');
window.addEventListener('online',()=>{if(dirty)scheduleSync();else pullFromCloud(false,true).catch(()=>{});});
window.addEventListener('focus',()=>{if(user&&!dirty)pullFromCloud(false,true).catch(()=>{});});
setInterval(()=>{if(user&&!dirty&&!syncing&&!conflictBusy&&document.visibilityState==='visible')pullFromCloud(false,true).catch(()=>{});},25000);

// Prevent a stale Editor tab from overwriting chapters imported in another tab.
window.addEventListener('storage',event=>{
 if(event.key===STORE&&event.newValue&&event.newValue!==JSON.stringify(state)){
   externalEditorChange=true;
   notify('WORKSPACE UPDATED IN ANOTHER TAB — reload before making changes');
 }
});
// Timed Writer handoff: append a new chapter only; never replace an existing one.
// The source draft and its recovery versions remain in the Writer.
function importWriterTransfer(){
 const token=new URLSearchParams(location.search).get('writerTransfer');
 if(!token)return;
 const key='qm_writer_transfer_'+token;
 try{
  const raw=localStorage.getItem(key);
  if(!raw){alert('Timed Writer transfer not found. Your draft remains available in Timed Writer. Export .txt there and import manually if needed.');return;}
  const payload=JSON.parse(raw);
  if(payload.id!==token||typeof payload.text!=='string'||typeof payload.title!=='string')throw Error('Invalid transfer data.');
  if(payload.text.length>10000000)throw Error('Chapter is too large for a browser transfer.');
  if(!state.chapters.some(ch=>ch.writerTransferId===token)){
    const before=state.chapters.length;
    addChapter(payload.title+' (Timed Writer)',payload.text);
    if(state.chapters.length!==before+1||current()?.text!==payload.text)throw Error('Chapter addition was not confirmed.');
    current().writerTransferId=token;
    writeLocal(true);
  }
  const verified=JSON.parse(localStorage.getItem(STORE)||'{}');
  if(!verified.chapters?.some(ch=>ch.writerTransferId===token))throw Error('Could not verify the transfer in Editor storage.');
  localStorage.removeItem(key);
  notify('New Timed Writer chapter imported · original draft preserved');
  history.replaceState({},'',location.pathname+location.hash);
 }catch(e){alert('Transfer could not be completed safely: '+e.message+'\nYour Timed Writer draft remains unchanged.');}
}
// Initial rendering; never embed manuscript text in shipped HTML or repository.
render();paintSync();importWriterTransfer();initSupabase();setTimeout(checkUnfinishedInlineEdit,350);
