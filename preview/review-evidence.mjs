import * as THREE from 'three';
import {createReviewVersions} from './review-versions.mjs';
import {mountReviewPanorama} from './review-panorama.mjs';

const el=(tag,text)=>{const node=document.createElement(tag);if(text)node.textContent=text;return node;};
const ns='http://www.w3.org/2000/svg';
const filePattern=/^[a-f0-9]{64}\.(?:jpg|jpeg|avif|webp|png|svg|json\.gz)$/;
const modeFrom=q=>q.get('compare') || ({existing:'before',demolition:'removals'}[q.get('condition')]) || q.get('option') || '';
const picker=(label,rows,selected,change)=>{
  const input=el('select');input.setAttribute('aria-label',label);
  for(const [value,title] of rows)input.append(new Option(title,value));
  input.value=selected;input.onchange=()=>change(input.value);return input;
};
function button(text,click){const b=el('button',text);b.type='button';b.onclick=click;return b;}
function release(root) {
  const owned=new Set();
  root?.traverse(node=>{
    if(node.geometry)owned.add(node.geometry);
    for(const mat of [].concat(node.material || [])){owned.add(mat);for(const value of Object.values(mat))if(value?.isTexture)owned.add(value);}
  });
  for(const resource of owned)resource.dispose();
}
export function reviewScopeMatch(scope,itemScope,rooms) {
  if(scope==='house' || scope===itemScope)return true;
  const [kind,id]=scope.split('/');
  return kind==='wall' && itemScope==='room/'+id ||
    kind==='level' && itemScope.startsWith('room/') && rooms.some(r=>r.id===itemScope.slice(5)&&r.levelId===id);
}
export function reviewReferenceModels(models,scope,id) {
  if(!id || scope.startsWith('wall/'))return [];
  if(scope==='house')return models.filter(m=>m.id===id&&m.scope.startsWith('level/'));
  return models.filter(m=>m.id===id&&m.scope===scope);
}

// The host supplies a revision-selected manifest of public assets. A historical study
// is always identified by the source revision that supplied it, even if its title says “selected”.
export async function mountReviewEvidence({host,stage,state,params=new URLSearchParams(),revisionId,manifestUrl,navigate,onChange,loadHistory,projectId}) {
  if(!manifestUrl)return {refresh(){},dispose(){}};
  if(!loadHistory && projectId) {
    loadHistory=async head=>{
      const rows=[];
      let cursor;
      do {
        const q=new URLSearchParams({head,limit:'50'});
        if(cursor)q.set('cursor',cursor);
        const res=await fetch('/api/projects/'+encodeURIComponent(projectId)+'/history?'+q);
        if([401,403].includes(res.status))return rows;
        if(!res.ok)throw Error('Version history unavailable.');
        const page=await res.json();
        let reachedArchive=false;
        for(const item of page.revisions||[]){
          if(item.id.startsWith('git:')){reachedArchive=true;continue;}
          const affected=(item.summaries||[]).map(s=>s.roomId).filter(Boolean);
          rows.push({revision:item.id,title:item.message||item.id,date:item.createdAt,scopes:affected.length?affected.map(id=>'room/'+id):['house']});
        }
        cursor=reachedArchive?null:page.nextCursor;
      } while(cursor);
      return rows;
    };
  }
  const base=new URL(manifestUrl,location.href);
  if(base.origin!==location.origin)throw Error('Review evidence must be hosted by the project.');
  const panel=el('details');panel.className='tk-review-evidence';
  const toggle=el('summary','Review design');panel.append(toggle);
  const body=el('div'),notice=el('output');notice.setAttribute('aria-live','polite');panel.append(body,notice);
  const style=el('style');style.textContent=`
    .tk-review-evidence{position:absolute;z-index:5;right:.65rem;top:3.6rem;box-sizing:border-box;background:white;color:#19372e;border:1px solid #aabbb2;border-radius:.4rem;padding:.45rem .65rem;font:14px system-ui;max-width:min(24rem,calc(100% - 1.3rem));max-height:calc(100% - 7rem);overflow:auto}
    .tk-review-evidence summary{cursor:pointer}.tk-review-evidence[open]{width:min(23rem,calc(100% - 1.3rem))}.tk-review-evidence [hidden]{display:none}
    .tk-review-evidence select{max-width:100%}.tk-review-evidence button,.tk-review-evidence select{font:inherit;padding:.3rem .4rem}
    .tk-review-evidence .tk-evidence-actions{display:flex;flex-wrap:wrap;gap:.3rem;margin:.5rem 0}
    .tk-review-evidence figure{margin:.5rem 0}.tk-review-evidence img,.tk-review-evidence canvas{display:block;width:100%;height:auto;max-height:36vh;object-fit:contain}
    .tk-review-versions{width:min(85rem,95vw);max-height:90vh;overflow:auto;border:1px solid #98aca3;border-radius:.5rem;color:#19372e;font:14px system-ui}
    .tk-review-versions header{display:flex;justify-content:space-between;align-items:center}.tk-review-versions h2{font-size:1.2rem}.tk-review-versions #comparison-cards{display:flex;flex-wrap:wrap;gap:.6rem}
    .tk-review-versions .comparison-card{flex:1 1 18rem;min-width:0}.tk-review-versions .comparison-view{position:relative;height:clamp(12rem,45vh,32rem)}.tk-review-versions .comparison-view :is(iframe,canvas){width:100%;height:100%;border:0}
    .tk-review-evidence canvas{aspect-ratio:16/10;touch-action:none}.tk-review-evidence small{display:block;margin:.35rem 0}.tk-review-evidence ol{padding-left:1.2rem}.tk-review-evidence li{margin:.45rem 0}.tk-review-evidence-expanded[open]{width:min(65rem,calc(100% - 1.3rem));}.tk-review-evidence-expanded img{max-height:58vh}
    [data-review-reference-sheet] > :not(.tk-reference-image){visibility:hidden}.tk-reference-image{pointer-events:none}
    [data-review-reference] .tk-review-tools button[aria-pressed],[data-review-reference] .tk-review-form{display:none}
    @media(max-width:640px){.tk-review-evidence{top:5.5rem;max-height:calc(100% - 9rem)}}
  `;
  host.append(style,panel);
  let manifest;
  try {
    const res=await fetch(base);if(!res.ok)throw Error();
    manifest=await res.json();
    if(manifest.schemaVersion!==1 || !Array.isArray(manifest.images) || !Array.isArray(manifest.models) || !/^[a-f0-9]{40}$/.test(manifest.sourceRevision))throw Error();
  } catch {body.textContent='The review collection is unavailable.';return {refresh(){},dispose(){style.remove();panel.remove();}};}
  const fileUrl=name=>{if(!filePattern.test(name))throw Error('Invalid review asset.');return new URL(name,base).href;};
  const stamp=manifest.sourceRevision.slice(0,7);
  const versions=projectId?createReviewVersions({host,projectId,state,stage,revisionId}):null;
  let query,scope,comparison,modelKey='',reference,stopPanorama,shownImage='',galleryScope='room',disposed=false,sequence=0;
  let capturedImage;
  let browserHistory=[],historyLoaded=false,historyPending=false,historyFailure=false;
  const snapshotHref=(revision,locationScope)=>{
    const link=new URL('/',location.href);link.searchParams.set('revision',revision);link.searchParams.set('scope',locationScope);return link.href;
  };
  function change(updates) {
    const next=new URLSearchParams(query);
    for(const [key,value] of Object.entries(updates)){if(value)next.set(key,value);else next.delete(key);}
    if(navigate)navigate(next);else{refresh(next);onChange?.(next);}
  }
  function cleanSheets() {
    for(const svg of host.querySelectorAll('[data-review-reference-sheet]')){
      svg.removeAttribute('data-review-reference-sheet');svg.querySelector('.tk-reference-image')?.remove();
    }
  }
  function clearReference() {
    stage.setReviewReference?.(null);release(reference);reference=undefined;
    host.removeAttribute('data-review-reference');cleanSheets();
  }
  function modelWarning() {return 'Historical reference · '+stamp+' · current design '+revisionId.slice(0,8);}
  function applyPlans(models) {
    for(const sheet of host.querySelectorAll('.tk-review-sheet svg[data-level-id]')) {
      const m=models.find(row=>scope==='house'?row.scope==='level/'+sheet.dataset.levelId:row.scope===scope);
      if(!m?.plan || m.bounds?.length!==4)continue;
      const image=document.createElementNS(ns,'image');image.classList.add('tk-reference-image');
      for(const [i,k] of ['x','y','width','height'].entries())image.setAttribute(k,String(m.bounds[i]));
      image.setAttribute('preserveAspectRatio','none');image.setAttribute('href',fileUrl(m.plan));
      sheet.querySelector('.tk-reference-image')?.remove();sheet.append(image);sheet.setAttribute('data-review-reference-sheet','');
    }
  }
  async function updateReference(models) {
    const key=[scope,comparison,query.get('view')].join('|');
    if(key===modelKey){if(models.length&&query.get('view')==='plan')applyPlans(models);return;}
    modelKey=key;const request=++sequence;clearReference();notice.textContent='';
    if(!comparison)return;
    if(!models.length){notice.textContent='No recorded comparison for this view.';return;}
    host.dataset.reviewReference=comparison;
    if(query.get('view')==='plan'){applyPlans(models);return;}
    let group=new THREE.Group();
    try {
      for(const m of models){
        const response=await fetch(fileUrl(m.file));if(!response.ok)throw Error();
        const bytes=new Uint8Array(await response.arrayBuffer());
        const json=bytes[0]===0x1f&&bytes[1]===0x8b ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json() : JSON.parse(new TextDecoder().decode(bytes));
        if(!json.object || json.images?.some(i=>typeof i.url==='string'&&!i.url.startsWith('data:')))throw Error();
        const object=await new THREE.ObjectLoader().parseAsync(json);
        group.add(object);if(disposed||request!==sequence){release(group);return;}
      }
      reference=group;stage.setReviewReference(reference);
    } catch {release(group);if(request===sequence&&!disposed){host.removeAttribute('data-review-reference');notice.textContent='Reference model unavailable. Showing the current design.';}}
  }
  function paintImages(parent) {
    let rows=galleryScope==='all'?manifest.images:manifest.images.filter(m=>reviewScopeMatch(scope,m.scope,state.model.rooms));
    if(comparison==='before')rows=rows.filter(x=>x.kind==='original');
    rows=[...new Map(rows.map(x=>[x.file,x])).values()];
    parent.append(picker('Preview collection',[['room','Current view'],['all','All house previews']],galleryScope,v=>{
      galleryScope=v;shownImage='';change({previews:v==='all'?'all':'on'});
    }));
    if (!comparison && !scope.startsWith('wall/') && query.get('view')!=='plan' && stage.capture) {
      parent.append(button('Capture current view',()=>{
        const capture=stage.capture();capturedImage=capture.dataUrl;
        shownImage='capture';draw();
      }));
    }
    if(shownImage==='capture'&&capturedImage){
      const image=el('img');image.src=capturedImage;image.alt='Current design at revision '+revisionId;
      parent.append(image,el('small','Current design · '+revisionId.slice(0,8)),button('Back to photos',()=>{shownImage='';draw();}));
      return;
    }
    const pano=(manifest.panoramas||[]).find(p=>reviewScopeMatch(scope,p.scope,state.model.rooms));
    if(pano&&comparison!=='before')parent.append(button(pano.title,()=>{shownImage='panorama';draw();}));
    if(shownImage==='panorama'&&pano){
      parent.append(button('Back to photos',()=>{shownImage='';draw();}));
      parent.append(el('small','Archived finish studies · '+stamp));
      stopPanorama=mountReviewPanorama(parent,pano.views,fileUrl);return;
    }
    if(!rows.length){parent.append(el('p','No public images for this view.'));return;}
    const row=rows.find(x=>x.file===shownImage) || rows[0];shownImage=row.file;
    parent.append(picker('Jump to preview',rows.map(x=>[x.file,x.title]),row.file,value=>{shownImage=value;draw();}));
    const fig=el('figure'),image=el('img');image.src=fileUrl(row.file);image.alt=row.title;
    fig.append(image,el('figcaption',row.caption),el('small',(row.kind==='original'?'Original photo':'Archived design study')+' · '+stamp));
    parent.append(fig,button('Enlarge',()=>panel.classList.toggle('tk-review-evidence-expanded')));
  }
  function paintHistory(parent) {
    if(loadHistory&&!historyLoaded&&!historyPending&&!historyFailure){
      historyPending=true;
      Promise.resolve().then(()=>loadHistory(revisionId)).then(rows=>{if(Array.isArray(rows))browserHistory=rows;historyLoaded=true;},()=>{historyFailure=true;})
        .finally(()=>{historyPending=false;if(!disposed&&query.has('history'))draw();});
    }
    const records=[...browserHistory,...manifest.history||[]].filter(e=>scope==='house'||e.scopes?.some(s=>reviewScopeMatch(scope,s,state.model.rooms)));
    const list=el('ol');
    for(const row of [...new Map(records.map(e=>[e.revision,e])).values()]){
      const li=el('li'),link=el('a',row.title);link.href=snapshotHref(row.revision,scope);
      li.append(link,el('small',(row.date||'').slice(0,10)+' · '+row.revision.replace(/^git:/,'').slice(0,8)));list.append(li);
    }
    parent.append(el('small','Current revision '+revisionId.slice(0,8)),list);
    if(!list.children.length)parent.append(el('p','No public room changes recorded in this collection.'));
  }
  function draw() {
    stopPanorama?.();stopPanorama=undefined;body.replaceChildren();
    const photos=query.has('previews'),timeline=query.has('history');
    const actions=el('div');actions.className='tk-evidence-actions';
    const b1=button('Previews',()=>change({previews:photos?null:'on',history:null}));
    const b2=button('Design history',()=>change({history:timeline?null:'on',previews:null}));
    if(versions && !['plan','wall'].includes(query.get('view')) && (scope==='house' || scope.startsWith('room/')))actions.append(button('Compare project versions',async e=>{
      const control=e.currentTarget;control.disabled=true;notice.textContent='';
      try{await versions.open(scope);}catch(error){if(!disposed)notice.textContent=error.message;}finally{control.disabled=false;}
    }));
    b1.setAttribute('aria-pressed',String(photos));b2.setAttribute('aria-pressed',String(timeline));actions.append(b1,b2);body.append(actions);
    const available=scope==='house'?manifest.models.filter(m=>m.scope.startsWith('level/')):manifest.models.filter(m=>m.scope===scope);
    const modes=[...new Map(available.map(m=>[m.id,m.title])).entries()];
    if(modes.length||comparison) {
      body.append(picker('Compare design',[['','Current design'],...modes.map(([id,title])=>[id,'Historical · '+title])],comparison,value=>{
        change({compare:['before','removals'].includes(value)?value:null,option:value&&!['before','removals'].includes(value)?value:null,condition:null});
      }));
      if(comparison)body.append(el('small',modelWarning()),button('Back to current design',()=>change({compare:null,condition:null,option:null})));
    }
    if(photos)paintImages(body);
    if(timeline)paintHistory(body);
  }
  function refresh(next) {
    const prev=scope;query=new URLSearchParams(next);scope=query.get('scope')||'house';comparison=modeFrom(query);
    if(prev!==scope)shownImage='';
    galleryScope=query.get('previews')==='all'?'all':'room';
    if(query.has('history')||query.has('previews')||comparison)panel.open=true;
    draw();void updateReference(reviewReferenceModels(manifest.models,scope,comparison));
  }
  refresh(params);
  return {refresh,dispose(){disposed=true;sequence++;stopPanorama?.();versions?.dispose();clearReference();panel.remove();style.remove();}};
}
