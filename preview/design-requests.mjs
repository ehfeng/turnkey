import {decisionFields,readDecision} from './proposal-decision.mjs';
import {drawRequestPlan,wallsOnLevel} from './design-request-plan.mjs';
import {createShowHintsButton,keyHint,shortcutHelp,shortcutKeys} from './keyboard-hints.mjs';
import {floorAnchorZ,footprintDimensions,levelToRoom} from './review-geometry.mjs';

const statuses = {open:'Open',changes_requested:'Changes requested',closed:'Declined',merged:'Accepted'};
const kinds = {added:'Added',removed:'Removed',modified:'Changed'};
const count = (n,word) => n+' '+word+(n===1?'':'s');
const makeId = () => crypto.randomUUID();
const schematicShortcuts=['schematic.rotate','schematic.zoom','schematic.reset'];

function element(tag, text, props = {}, children = []) {
  const node=document.createElement(tag);
  if (text != null) node.textContent=text;
  for (const [name,value] of Object.entries(props)) {
    if (value != null) node.setAttribute(name,String(value));
  }
  node.append(...children);
  return node;
}

function button(label, action, {key=label, disabled=false, className='',pressed} = {}) {
  const node=element('button',label,{type:'button',class:className,'data-focus':key,'aria-pressed':pressed});
  node.disabled=disabled;
  node.addEventListener('click',action);
  return node;
}

function heading(text, level=2) {
  return element('h'+level,text);
}

function field(label, input) {
  input.setAttribute('aria-label',label);
  return element('label',null,{class:'dr-field'},[element('span',label),input]);
}

function select(name, entries, value, change) {
  const input=element('select',null,{name,'data-focus':name},entries.map(([id,label])=>element('option',label,{value:id})));
  if (entries.some(([id])=>id===value)) input.value=value;
  if (change) input.addEventListener('change',()=>change(input.value));
  return input;
}

function multiline(name, value, change, required=false) {
  const input=element('textarea',null,{name,rows:3,maxlength:2048,'data-focus':name});
  input.value=value;
  input.required=required;
  input.addEventListener('input',()=>change(input.value));
  return input;
}

function inputText(name,value,change,{limit=120,required=false}={}) {
  const input=element('input',null,{name,type:'text',maxlength:limit,'data-focus':name});
  input.value=value;
  input.required=required;
  input.addEventListener('input',()=>change(input.value));
  return input;
}

const groupList = (state,group)=>group==='instances'?state?.design?.instances??[]:state?.model?.[group]??[];
const recordLabel = (row,fallback)=>row.name || row.label || fallback;
const statusBadge = status=>element('span',statuses[status]??status,{class:'dr-status dr-status-'+status});
const requestHref = (projectId, params={})=>'/design-requests?'+new URLSearchParams({projectId,...params});

export function mountDesignRequests({host,call,projectId,signedIn,owner,signInUrl='/edit'}) {
  const root=element('div',null,{class:'dr-workspace'});
  const output=element('p',null,{class:'dr-feedback',role:'status','aria-live':'polite'});
  let page=element('div');
  root.append(output,page);
  host.replaceChildren(root);

  let publication, requests=[], forks=[], fork, request, preview, merge;
  let selected=new Set(), activeChange, mode='overlay', fit='changes', levelId, pending=false, confirmPublish=false;
  let forkTitle='', description='', comment='', editing=null, pickTarget=null, pickedPoint=null;
  let redraw=()=>{}, cleanResize=()=>{}, refocus=null, filter='all', returnView;
  let destination, confirmDecline=false, confirmWithdraw=false;
  let spatial=false, camera={}, decision={};
  const retries=new Map();
  const forkSummaries=new Map();
  const selection=new URLSearchParams(location.search);

  function reveal(selector) {
    const target=root.querySelector(selector);
    if (!target) return;
    if (!target.hasAttribute('tabindex')) target.tabIndex=-1;
    target.focus({preventScroll:true});
    const desktopPlan=selector==='.dr-plan' && matchMedia('(min-width: 44.01rem)').matches;
    if (selector==='.dr-page-title h1' ||
      (desktopPlan && root.querySelector('.dr-head')?.offsetHeight < innerHeight*.34)) {
      root.scrollIntoView({block:'start'});
    } else target.scrollIntoView({block:'start'});
  }

  // Keep a partial selection across reloads of this exact fork version in
  // this tab. Only indices are needed. No plan data or form text is stored.
  function selectionKey() {
    return JSON.stringify(['design-selection',projectId,fork.forkId,request?.requestId,request?.version]);
  }
  function rememberSelection() {
    try {
      sessionStorage.setItem(selectionKey(),JSON.stringify({
        version:fork.version,indices:fork.changes.flatMap((row,i)=>selected.has(row.id)?[i]:[]),
      }));
    } catch { /* Private browsing may disable storage. */ }
  }
  function initialSelection() {
    try {
      const entry=JSON.parse(sessionStorage.getItem(selectionKey()));
      if (entry?.version===fork.version && Array.isArray(entry.indices))
        return new Set(entry.indices.map(i=>fork.changes[i]?.id).filter(Boolean));
    } catch { /* Fall back to the submitted selection or the current fork. */ }
    const previous=request && new Set(request.changes.map(change=>change.id));
    return new Set(fork.changes.filter(change=>!previous||previous.has(change.id)).map(change=>change.id));
  }

  function feedback(text='',error=false) {
    output.textContent=text;
    output.classList.toggle('dr-error',error);
  }

  function changeUrl(params) {
    history.replaceState(null,'',requestHref(projectId,params));
  }

  async function action(name,args={}) {
    const key=JSON.stringify([name,args]);
    const operationId=retries.get(key)??makeId();
    try {
      const result=await call(name,{...args,operationId});
      retries.delete(key);
      return result;
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) {
        retries.set(key,operationId);
      } else {
        retries.delete(key);
      }
      throw error;
    }
  }

  async function run(work, message, {keepForm=false}={}) {
    if (pending) return;
    pending=true;
    page.inert=true;
    root.setAttribute('aria-busy','true');
    feedback('Working…');
    let succeeded=false;
    try {
      await work();
      succeeded=true;
      feedback(message);
    } catch (error) {
      destination=undefined;
      if (request && !fork && ['stale_design_review','stale_design_head','stale_design_version',
          'design_request_closed','design_request_not_open'].includes(error.code)) {
        resetView(request);
        feedback('The proposal or home changed. Refresh to review the latest version.',true);
        output.append(' ',button('Refresh proposal',()=>openRequest(request.requestId)));
      } else if (request && !fork && error.code==='design_request_conflicts') {
        feedback('The proposal conflicts with your current home. Ask the author to revise it before merging.',true);
        output.append(' ',button('Go to discussion',()=>reveal('.dr-discussion')));
      } else feedback(error?.message || 'We couldn’t complete this action. Try again.',true);
    } finally {
      pending=false;
      page.inert=false;
      root.removeAttribute('aria-busy');
      if (succeeded || !keepForm) render();
    }
  }

  async function refreshLists() {
    if (!signedIn) return;
    const [nextRequests,nextForks]=await Promise.all([
      call('list_fork_proposals',{}),
      call('list_design_forks',{}),
    ]);
    requests=nextRequests.requests;
    forks=nextForks.forks;
  }

  function resetView(data) {
    preview=undefined;
    merge=undefined;
    activeChange=undefined;
    levelId=data?.changes.find(change=>change.levelId)?.levelId;
    editing=null;
    pickTarget=null;
    pickedPoint=null;
    filter='all';
    mode='overlay';
    fit='changes';
    spatial=false;
    camera={};
    returnView=undefined;
    confirmDecline=false;
    decision={};
    confirmPublish=false;
    confirmWithdraw=false;
    destination='.dr-page-title h1';
  }

  function showRequest(value) {
    fork=undefined;
    request=value;
    comment='';
    resetView(value);
    changeUrl({requestId:value.requestId});
  }

  function showFork(value, resubmission) {
    request=resubmission;
    fork=value;
    noteFork();
    forkTitle=request?.title??'';
    description=request?.description??'';
    selected=initialSelection();
    resetView(value);
    changeUrl({forkId:value.forkId,...(resubmission?{requestId:resubmission.requestId}:{})});
  }

  function noteFork() {
    const rooms=new Set(fork.changes.map(change=>roomFor(change,fork).name));
    forkSummaries.set(fork.forkId,{
      version:fork.version,total:fork.changes.length,
      summary:[...rooms].slice(0,2).join(' · ')+(rooms.size>2?'…':''),
    });
  }

  function showHome() {
    if (!discardEdit()) return;
    fork=undefined;
    request=undefined;
    resetView();
    changeUrl({});
    feedback();
    render();
  }

  function openFork(id,resubmission) {
    return run(async()=>{
      const [value,previous]=await Promise.all([
        call('get_design_fork',{forkId:id}),
        resubmission && call('get_fork_proposal',{requestId:resubmission.requestId}),
      ]);
      if (previous && !canRevise(previous)) return showRequest(previous);
      showFork(value,previous);
    });
  }

  function canRevise(item) {
    return item.status==='open' || item.status==='changes_requested';
  }

  function openRequest(id) {
    if (!discardEdit()) return;
    return run(async()=>showRequest(await call('get_fork_proposal',{requestId:id})));
  }

  function forkDesign() {
    return run(async()=>{
      const fromFloor=levelId;
      const value=await action('fork_design',{publicationId:publication.publicationId});
      showFork(value);
      levelId=fromFloor;
      await refreshLists();
    });
  }

  function publish() {
    return run(async()=>{
      publication=await action('publish_design',{expectedHeadRevisionId:publication.headRevisionId});
      confirmPublish=false;
    },'Design published. Anyone can sign in to make a copy.');
  }

  function unpublish() {
    return run(async()=>{
      const result=await action('unpublish_design',{publicationId:publication.publicationId});
      publication=result;
      confirmPublish=false;
    },'The published design has been withdrawn.');
  }

  function edit(edits) {
    return run(async()=>{
      const previousIds = new Set(fork.changes.map(change=>change.id));
      const includeAll = selected.size===previousIds.size;
      fork=await action('edit_design_fork',{forkId:fork.forkId,expectedVersion:fork.version,edits});
      noteFork();
      selected=new Set(fork.changes.filter(change=>includeAll || selected.has(change.id) || !previousIds.has(change.id)).map(change=>change.id));
      preview=undefined;
      rememberSelection();
      editing=editing?.afterSave??null;
      activeChange=undefined;
      mode='overlay';
      fit='floor';
      destination=fork.changes.length && matchMedia('(max-width: 44rem)').matches ? '.dr-choose' : '.dr-plan';
      filter='all';
      pickTarget=null;
      pickedPoint=null;
    },'Saved to your private fork.',{keepForm:true});
  }

  function setChangeSelection(id,checked) {
    if (checked) selected.add(id);
    else selected.delete(id);
    preview=undefined;
    rememberSelection();
    feedback();
    render();
  }

  function openPreview() {
    if (editing?.dirty) {
      feedback('Save or discard your edit before previewing the proposal.',true);
      reveal('.dr-editor');
      return;
    }
    return run(async()=>{
      const changeIds=fork.changes.filter(row=>selected.has(row.id)).map(row=>row.id);
      const result=await call('preview_fork_proposal',{forkId:fork.forkId,expectedVersion:fork.version,changeIds});
      preview={...result,changeIds};
      returnView={levelId,filter,editing,activeChange,mode,fit};
      filter='all';
      fit='changes';
      activeChange=undefined;
      editing=null;
      pickTarget=null;
      pickedPoint=null;
      levelId=preview.changes.find(change=>change.levelId)?.levelId;
      mode='overlay';
      destination='.dr-page-title h1';
    });
  }

  function continueEditing() {
    ({levelId,filter,editing,activeChange,mode,fit}=returnView);
    spatial=false;
    camera={};
    preview=undefined;
    destination='.dr-change-list';
    feedback();
    render();
  }

  function submitRequest(event) {
    event.preventDefault();
    if (!preview || pending) return;
    return run(async()=>{
      const {changeIds}=preview;
      const result=await action('submit_fork_proposal',{
        forkId:fork.forkId,expectedVersion:fork.version,changeIds,title:forkTitle.trim(),description:description.trim(),
        ...(request?{requestId:request.requestId,expectedRequestVersion:request.version}:{}),
      });
      showRequest(result);
      await refreshLists();
    },'Proposal submitted.');
  }

  function review(actionName,notes={}) {
    return run(async()=>{
      request=await action('review_fork_proposal',{
        requestId:request.requestId,expectedRequestVersion:request.version,action:actionName,message:comment.trim(),...notes,
      });
      comment='';
      confirmDecline=false;
      merge=undefined;
      await refreshLists();
    },actionName==='comment'?'Comment posted.':actionName==='decline'?'Proposal declined. The home is unchanged.':'Changes requested.');
  }

  function prepare() {
    return run(async()=>{
      merge=await call('prepare_fork_merge',{requestId:request.requestId,expectedRequestVersion:request.version});
      activeChange=undefined;
      levelId=merge.changes.find(change=>change.levelId)?.levelId;
      mode='overlay';
      fit='changes';
      filter='all';
      confirmDecline=false;
      decision={};
      destination='.dr-plan';
    });
  }

  function accept(notes) {
    return run(async()=>{
      request=await action('accept_fork_proposal',{
        requestId:request.requestId,expectedRequestVersion:request.version,expectedHeadRevisionId:merge.headRevisionId,reviewId:merge.reviewId,...notes,
      });
      merge=undefined;
      destination='.dr-page-title h1';
      [publication]=await Promise.all([call('get_public_design',{}),refreshLists()]);
    },'Proposal accepted and merged into main. The public snapshot is unchanged.');
  }

  function homeLink() {
    const href=host.dataset.homeUrl;
    return href?element('a','House viewer',{href,class:'dr-home-link'}):null;
  }

  function header(title, detail, controls=[]) {
    const links=[];
    if (!signedIn && host.dataset.brandLogo) {
      links.push(element('a',null,{href:'/',class:'dr-brand'},[
        element('img',null,{src:host.dataset.brandLogo,alt:'turnkey'}),
      ]));
    }
    const viewer=homeLink();
    if (viewer) links.push(viewer);
    if (fork || request) links.push(button('Proposals',showHome,{className:'dr-crumb'}));
    if (signedIn && !links.length) controls=[element('a','Home',{href:'/'}),...controls];
    const crumb=links.length?element('nav',null,{'aria-label':'Proposal navigation',class:'dr-crumbs'},links):null;
    const block=element('div',null,{class:'dr-page-title'},[heading(title,1)]);
    if (detail) block.append(element('p',detail));
    if (request&&!fork) {
      block.append(statusBadge(request.status));
      if (request.version) block.append(element('span','Version '+request.version,{class:'dr-version'}));
    }
    return element('div',null,{class:'dr-head'},[...(crumb?[crumb]:[]),element('div',null,{class:'dr-title-row'},[
      block,element('div',null,{class:'dr-actions'},controls),
    ])]);
  }

  function publicationControls() {
    const actions=[];
    if (publication?.publicationId) {
      if (signedIn) actions.push(button('Fork the design',forkDesign,{className:'dr-primary'}));
      else actions.push(element('a','Sign in to fork',{href:signInUrl,class:'dr-primary'}));
    }
    if (owner && publication?.headRevisionId) {
      const label=publication.publicationId?'Manage snapshot':'Publish design';
      actions.push(button(label,()=>{
        confirmPublish=!confirmPublish;
        confirmWithdraw=false;
        render();
      },{pressed:confirmPublish,className:publication.publicationId?'':'dr-primary'}));
    }
    return actions;
  }

  function publishPanel() {
    if (confirmWithdraw) return element('section',null,{class:'dr-card dr-publish'},[
      heading('Withdraw this snapshot?'),
      element('p','People will lose access to the shared link. Existing private forks and proposals will still be available.'),
      element('div',null,{class:'dr-actions'},[
        button('Withdraw snapshot',unpublish,{className:'dr-danger'}),
        button('Cancel',()=>{confirmWithdraw=false;render();}),
      ]),
    ]);
    const current=publication.publicationId&&publication.headRevisionId===publication.revisionId;
    return element('section',null,{class:'dr-card dr-publish'},[
      heading(current?'Your snapshot matches main':'Publish a forkable snapshot',2),
      element('p','Anyone can view and fork this revision’s room names, measured geometry, openings and furniture layout. Publish when you’re ready to share those details.'),
      element('div',null,{class:'dr-actions'},[
        ...(!current?[button(publication.publicationId?'Update snapshot from main':'Publish snapshot',publish,{className:'dr-primary'})]:[]),
        button(current?'Done':'Cancel',()=>{confirmPublish=false;render();}),
        ...(publication.publicationId?[button('Withdraw snapshot',()=>{confirmWithdraw=true;render();},{className:'dr-danger'})]:[]),
      ]),
    ]);
  }

  function listing(title, items, makeRow, empty) {
    const section=element('section',null,{class:'dr-card dr-listing'},[heading(title),element('ul')]);
    const list=section.lastElementChild;
    if (items.length) list.append(...items.map(item=>element('li',null,{},[makeRow(item)])));
    else list.replaceWith(element('p',empty,{class:'dr-subtle'}));
    return section;
  }

  function overview() {
    const descriptionText=publication?.publicationId
      ? 'Fork this plan to make a private copy. Choose which changes to send to the homeowner. Only the owner can merge them.'
      : 'There’s no published design for this home.';
    const children=[
      header('Proposals',descriptionText,publicationControls()),
      ...(confirmPublish&&owner?[publishPanel()]:[]),
    ];
    const panels=element('div',null,{class:'dr-overview-panels'});
    if (publication?.state) panels.append(plan({base:publication.state,state:publication.state,changes:[]},{label:'Published design',baseline:true}));
    if (signedIn) panels.append(listing(owner?'Proposals for review':'Your proposals',requests,item=>{
      const row=button(item.title,()=>openRequest(item.requestId),{key:'request-'+item.requestId,className:'dr-list-row'});
      row.append(statusBadge(item.status));
      return row;
    },owner?'Proposals will appear here for your review.':'Your submitted designs and feedback will appear here.'));
    if (signedIn) panels.append(listing('Your private forks',forks,item=>{
      const related=requests.filter(entry=>entry.forkId===item.forkId);
      const known=forkSummaries.get(item.forkId);
      const draft='Draft '+(forks.length-forks.indexOf(item));
      const title=draft+(known?.summary?' · '+known.summary:'');
      const row=button(title,()=>openFork(item.forkId),{key:'fork-'+item.forkId,className:'dr-list-row'});
      const hint=known?.total?count(known.total,'change'):(known?.version??item.version)===1?'Start editing':'Resume editing';
      row.append(element('span',related.length?'New proposal':hint,{class:'dr-subtle'}));
      const revisions=related.filter(canRevise).map(entry=>{
        const revise=button(entry.title,()=>openFork(item.forkId,entry),{key:'revise-'+entry.requestId,className:'dr-list-row'});
        revise.append(element('span','Revise proposal',{class:'dr-subtle'}));
        return revise;
      });
      return element('div',null,{},[...revisions,row]);
    },'Fork the published design to start proposing changes.'));
    children.push(panels);
    return children;
  }

  function changeSummary(data) {
    const changes=data.changes;
    if (!changes.length) return 'No design changes';
    const labels = ['added','modified','removed'].map(kind=>{
      const total=changes.filter(row=>row.kind===kind).length;
      return total?total+' '+kinds[kind].toLowerCase():'';
    }).filter(Boolean);
    const rooms=new Set(changes.flatMap(change=>change.roomIds??(change.roomId?[change.roomId]:[])));
    return labels.join(' · ')+(rooms.size?' · '+count(rooms.size,'room'):'');
  }

  function chooseChange(change) {
    const level = change.levelId ?? roomFor(change).room?.levelId;
    if (level && level!==levelId && !discardEdit()) return;
    if (level) levelId=level;
    activeChange=activeChange===change.id?undefined:change.id;
    refocus='change-'+change.id;
    render();
    const target=root.querySelector('.dr-plan');
    if (target.getBoundingClientRect().bottom<innerHeight*.5 || matchMedia('(max-width: 44rem)').matches)
      target.scrollIntoView({block:'start'});
  }

  function plan(data,{label='Plan comparison',baseline=false,editable=false,changeNumbers}={}) {
    const levels=new Map([...groupList(data.base,'levels'),...groupList(data.state,'levels')].map(row=>[row.id,row]));
    const visible=levels.has(levelId)?levelId:levels.keys().next().value;
    if (visible) levelId=visible;
    const card=element('section',null,{class:'dr-card dr-plan','aria-label':label},[]);
    const header=element('div',null,{class:'dr-plan-header'},[heading(label)]);
    if (levels.size) {
      const picker=select('floor',[...levels].map(([id,row])=>{
        const total=data.changes.filter(change=>change.levelId===id).length;
        return [id,recordLabel(row,'Level')+(total?' · '+count(total,'change'):'')];
      }),visible,value=>{
        if (!discardEdit()) { picker.value=visible; return; }
        levelId=value;
        filter='all';
        editing=null;
        pickTarget=null;
        activeChange=undefined;
        pickedPoint=null;
        render();
      });
      header.append(field('Level',picker));
    }
    card.append(header);
    if (merge) card.append(element('p','Before shows your home on main. After shows the result if you approve.',{class:'dr-subtle'}));
    else if (request&&!fork) card.append(element('p','Comparing the published snapshot with this proposal.',{class:'dr-subtle'}));
    else if (editable&&data.changes.length) card.append(element('p','All saved edits are visible here. Preview to see only your selection.',{class:'dr-subtle'}));
    if (!baseline && data.changes.length) {
      const modes=element('div',null,{class:'dr-segment',role:'group','aria-label':'Plan view'});
      for (const [id,name] of [['before','Before'],['after','After'],['changes','Changes only'],['overlay','Overlay'],['compare','Side by side']]) {
        modes.append(button(name,()=>{mode=id;render();},{pressed:mode===id}));
      }
      card.append(modes);
    }
    if (data.changes.length) {
      const display=element('div',null,{class:'dr-plan-tools'});
      if (mode!=='changes') display.append(button(fit==='floor'?'Fit changes':'Fit floor',()=>{
        fit=fit==='floor'?'changes':'floor';
        activeChange=undefined;
        render();
      },{key:'fit-extent'}));
      if (activeChange) display.append(button('Clear focus',()=>{activeChange=undefined;render();}));
      if (!editable) display.append(button('3D schematic',()=>{
        spatial=!spatial;
        render();
      },{pressed:spatial}));
      card.append(display);
    }
    const useSpatial=spatial&&!editable&&!baseline;
    if (editable) {
      const hint=mode==='before'?'Switch to After to edit on the plan.':
        mode==='changes'?'Choose After to see the full plan and unsaved edits.':
        pickTarget?.hint ?? 'Select a room or object to edit it. Blue marks your selection.';
      const guide=element('div',null,{class:'dr-edit-guide'},[element('span',hint)]);
      if (pickTarget) {
        card.classList.add('dr-picking');
        guide.append(button('Cancel pick',()=>{
          pickTarget=null;
          render();
          revealEditor();
        }));
      }
      card.append(guide);
    }
    const grid=element('div',null,{class:'dr-plan-grid'+(mode==='compare'&&!baseline?' dr-compare':'')});
    const layers=mode==='compare'&&!baseline?[['before','Before'],['after','After']]:[[baseline?'after':mode,null]];
    const draws=[], scenes=[];
    for (const [drawing,caption] of layers) {
      const canvas=element('canvas',caption || label,{
        class:'dr-canvas',role:'img','aria-label':caption?caption+' floor plan':label+(editable?' with proposed changes':''),
      });
      const canEdit=editable && drawing!=='before';
      if (canEdit) canvas.dataset.editable='true';
      const frame=element('figure',null,{},[canvas]);
      if (caption) frame.prepend(element('figcaption',caption));
      grid.append(frame);
      let planReference;
      if (canEdit && !pickTarget) canvas.addEventListener('pointermove',event=>{
        const shape=planReference?.hitTest([event.offsetX,event.offsetY]);
        canvas.style.cursor=shape?'pointer':'';
        canvas.title=shape?'Edit '+(shape.name || shape.kind || {walls:'wall',rooms:'room',instances:'furniture'}[shape.group]):'';
      });
      canvas.addEventListener('click',event=>{
        if (useSpatial || !planReference || pending) return;
        const bounds=canvas.getBoundingClientRect();
        const point=[event.clientX-bounds.left,event.clientY-bounds.top];
        if (pickTarget) {
          if (!canEdit || mode==='changes') return;
          const coordinates=planReference.unproject(point).map(Math.round);
          pickTarget.assign(coordinates,group=>planReference.hitTest(point,group));
          return;
        }
        const distance=target=>Math.hypot(point[0]-target.point[0],point[1]-target.point[1]);
        const tag=planReference.tags.filter(mark=>distance(mark)<(canEdit?12:18)).sort((a,b)=>distance(a)-distance(b))[0];
        const hit=tag&&data.changes.find(change=>change.id===tag.id);
        if (hit) chooseChange(hit);
        else if (canEdit) {
          const feature=planReference.hitTest(point);
          if (feature) chooseObject(feature.group,feature.id,true);
        }
      });
      draws.push(()=>{
        if (useSpatial) return;
        planReference=drawRequestPlan(canvas,{
          ...data,changeNumbers,levelId:visible,selectedId:activeChange,mode:drawing,fit,
          focusedChange:data.changes.find(change=>change.id===activeChange),
          ...(canEdit?{editing,pick:pickedPoint}:{}),
        });
      });
      if (useSpatial) {
        void import('./design-request-spatial.mjs').then(({mountSpatialComparison})=>{
          if (!canvas.isConnected) return;
          const scene=mountSpatialComparison(canvas,{
            ...data,changeNumbers,levelId:visible,selectedId:activeChange,mode:drawing,fit,camera,
            focusedChange:data.changes.find(change=>change.id===activeChange),
            onChange:id=>{
              const change=data.changes.find(row=>row.id===id);
              if (change) chooseChange(change);
            },
            onCameraChange:()=>{for (const item of scenes) item.resize();},
          });
          scenes.push(scene);
          if (!scene.interactive) return;
          canvas.setAttribute('aria-keyshortcuts',schematicShortcuts.map(id=>shortcutKeys(id)).join(' '));
          shortcutHelp(canvas,schematicShortcuts);
          if (!grid.querySelector('.dr-view-hint')) {
            grid.before(element('p','Existing walls cut away · Drag to rotate · Scroll to zoom',{class:'dr-view-controls'}));
            grid.append(element('div',null,{class:'dr-view-hint tk-hint-group'},
              schematicShortcuts.map(id=>keyHint(id))));
            card.append(createShowHintsButton());
          }
        }).catch(error=>{if (card.isConnected) feedback(error.message,true);});
      }
    }
    card.append(grid);
    if (data.changes.length && !data.changes.some(row=>!row.levelId||row.levelId===visible)) {
      card.append(element('p','No changes on this floor. Choose a level with changes to compare.',{class:'dr-plan-note'}));
    }
    if (data.changes.length) {
      const legend=element('div',null,{class:'dr-legend','aria-label':'Plan legend'},[
        element('span','Existing',{class:'dr-legend-neutral'}),
        element('span','Previous or removed',{class:'dr-legend-old'}),
        element('span','Added or changed',{class:'dr-legend-new'}),
      ]);
      if (data.changes.some(row=>row.kind==='modified'&&row.group==='instances'&&
          (row.before?.xMm!==row.after?.xMm || row.before?.yMm!==row.after?.yMm || row.before?.roomId!==row.after?.roomId)))
        legend.append(element('span','Movement',{class:'dr-legend-arrow'}));
      card.append(legend);
    }
    const onFloor=data.changes.filter(change=>change.levelId===visible);
    const focusChange=activeChange?data.changes.find(row=>row.id===activeChange):!editable&&onFloor.length===1?onFloor[0]:null;
    if (focusChange) {
      const note=element('p',null,{class:'dr-plan-note'+(!activeChange?' dr-small-screen':'')},[
        element('strong',focusChange.title+' '),element('span',kinds[focusChange.kind]+' · '+focusChange.detail),
      ]);
      grid.before(note);
    }
    redraw=()=>{
      for (const draw of draws) draw();
      for (const scene of scenes) scene.resize();
    };
    const resize=new ResizeObserver(redraw);
    // A webfont swap can change label metrics without resizing the drawing.
    document.fonts?.addEventListener('loadingdone',redraw);
    requestAnimationFrame(()=>{
      if (!card.isConnected) return;
      resize.observe(card);
      redraw();
    });
    cleanResize=()=>{
      document.fonts?.removeEventListener('loadingdone',redraw);
      resize.disconnect();
      for (const scene of scenes) scene.destroy();
    };
    return card;
  }

  function roomFor(change,data=merge??preview??fork??request) {
    const roomId=change.roomId ?? change.roomIds?.[0];
    const room=[...groupList(data?.state??{},'rooms'),...groupList(data?.base??{},'rooms')].find(row=>row.id===roomId);
    return {id:roomId??'shared',room,name:room?.name??'Shared design'};
  }

  function changeList(data, selectable) {
    const section=element('section',null,{class:'dr-card dr-change-list'},[
      heading(selectable?'Choose changes':merge?'Changes to main':preview?'Included in this proposal':'Proposed changes'),
      element('p',changeSummary(data),{class:'dr-subtle'}),
    ]);
    if (!data.changes.length) {
      section.append(element('p',selectable?'Edit an object on the plan to start a proposal.':'No layout changes in this comparison.',{class:'dr-empty'}));
      return section;
    }
    if (selectable) {
      const all=data.changes.every(row=>selected.has(row.id));
      const toggle=button(all?'Clear selection':'Select all',()=>{
        selected=new Set(all?[]:data.changes.map(row=>row.id));
        rememberSelection();
        feedback();
        render();
      },{key:'select-all'});
      section.append(element('p','Check an object to include all its edits. Select its name to find it on the plan.',{class:'dr-subtle'}));
      section.append(element('div',null,{class:'dr-change-controls'},[
        element('strong',selected.size+' of '+data.changes.length+' selected',{role:'status'}),
        toggle,
      ]));
    }
    const rooms=new Map();
    const filterRooms=new Map();
    for (const change of data.changes) {
      const {id,name}=roomFor(change,data);
      if (!rooms.has(id)) rooms.set(id,{name,changes:[]});
      rooms.get(id).changes.push(change);
      for (const roomId of new Set([id,...(change.roomIds??[])])) {
        filterRooms.set(roomId,roomFor({roomId},data).name);
      }
    }
    if (filterRooms.size>1 && !preview && !merge) {
      section.append(field('Filter by room',select('room-filter',[['all','All rooms'],...filterRooms],
        filter,value=>{
          const change=value==='all'?undefined:data.changes.find(row=>roomFor(row,data).id===value||row.roomIds?.includes(value));
          const next=groupList(data.state,'rooms').find(room=>room.id===value)?.levelId??change?.levelId;
          if (next && next!==levelId) {
            if (!discardEdit()) {render();return;}
            levelId=next;
            editing=pickTarget=pickedPoint=null;
          }
          activeChange=undefined;
          filter=value;
          render();
        })));
      if (filter!=='all') section.append(element('p',selectable
        ? 'The filter only changes this list. Selected objects in other rooms are still included.'
        : 'This filter narrows the list. The plan still shows the floor.',{class:'dr-subtle'}));
    }
    for (const [roomId,{name,changes}] of rooms) {
      const visible=filter==='all'||!filterRooms.has(filter) ? changes :
        changes.filter(change=>filter===roomId || change.roomIds?.includes(filter));
      if (!visible.length) continue;
      const rows=visible.map(change=>{
        const number=data.changes.indexOf(change)+1;
        const row=element('li',null,{class:'dr-change-row'+(activeChange===change.id?' dr-active-change':'')+
          (selectable&&!selected.has(change.id)?' dr-omitted':'')});
        if (selectable) {
          const checkbox=element('input',null,{type:'checkbox','aria-label':'Include '+change.title,'data-focus':'select-'+change.id});
          checkbox.checked=selected.has(change.id);
          checkbox.addEventListener('change',()=>setChangeSelection(change.id,checkbox.checked));
          row.append(element('label',null,{class:'dr-check'},[checkbox]));
        }
        const inspect=button(null,()=>chooseChange(change),{key:'change-'+change.id,pressed:activeChange===change.id,className:'dr-inspect'});
        inspect.setAttribute('aria-label','Show change '+number+' on plan: '+change.title+'. '+change.detail);
        inspect.append(
          element('span',String(number),{class:'dr-change-number dr-kind-'+change.kind}),
          element('span',null,{},[
            element('strong',change.title,{title:change.title}),
            element('small',kinds[change.kind]+' · '+change.detail,{class:'dr-row-detail'}),
          ]),
        );
        row.append(inspect);
        return row;
      });
      section.append(heading(name,3),element('ul',null,{},rows));
    }
    return section;
  }

  function discardEdit() {
    if (editing?.dirty && !confirm('Discard your unsaved edit?')) return false;
    editing=null;
    pickTarget=null;
    pickedPoint=null;
    return true;
  }

  function revealEditor() {
    const editor=root.querySelector('.dr-editor');
    editor.focus({preventScroll:true});
    editor.scrollIntoView({block:'nearest'});
  }

  function chooseObject(group,target,fromPlan=false) {
    if (group!==editing?.group || target!==editing.target) {
      if (!discardEdit()) { render(); return; }
      editing={group,target};
      if (!fromPlan) {
        activeChange=undefined;
        fit='floor';
        if (mode==='before' || mode==='changes') mode='after';
      }
    }
    feedback();
    render();
    if (fromPlan) revealEditor();
  }

  function editPanel() {
    const state=fork.state;
    const groups=[['instances','Furniture'],['walls','Walls'],['openings','Doors & windows'],['rooms','Room footprints']];
    const allRooms=groupList(state,'rooms').filter(row=>row.levelId===levelId);
    const roomNames=new Map(allRooms.map(room=>[room.id,recordLabel(room,'Room')]));
    const walls=wallsOnLevel(state.model,levelId);
    const wallNames=new Map(walls.map((wall,index)=>[wall.id,recordLabel(wall,'Wall '+(index+1))]));
    const wallAssets=new Set(groupList(state,'instances').filter(row=>row.wallMount).map(row=>row.assetRevision));
    const floorAssets=(state.catalog?.assets??[]).filter(asset=>footprintDimensions(asset) &&
      !wallAssets.has(asset.id) && ['floor',undefined].includes(asset.placementEnvelope?.support));
    const belongs={
      instances:row=>roomNames.has(row.roomId),
      walls:row=>wallNames.has(row.id),
      openings:row=>wallNames.has(row.wallId),
      rooms:row=>row.levelId===levelId,
    };
    const active=editing?.group ?? groups.find(([id])=>groupList(state,id).some(belongs[id]))?.[0] ?? 'instances';
    const rows=groupList(state,active).filter(row=>belongs[active](row));
    const optionFor = {
      instances:row=>recordLabel(state.catalog?.assets.find(asset=>asset.id===row.assetRevision)??{},'Furniture')+
        (allRooms.length>1?' · '+roomNames.get(row.roomId):''),
      walls:row=>wallNames.get(row.id),
      openings:row=>(row.kind==='window'?'Window':'Door')+' · '+wallNames.get(row.wallId),
      rooms:(row,index)=>recordLabel(row,'Room '+(index+1)),
    }[active];
    const names=new Map();
    const options=rows.map((row,index)=>{
      const name=optionFor(row,index);
      const number=(names.get(name)??0)+1;
      names.set(name,number);
      return [row.id,number===1?name:name+' ('+number+')'];
    });
    const adds=[];
    if (active==='instances' && floorAssets.length && allRooms.length) adds.push(['new','Add furniture']);
    if (active==='walls' && allRooms.length) adds.push(['new','Add wall']);
    if (active==='openings' && walls.length) adds.push(['new-door','Add door'],['new-window','Add window']);
    options.push(...adds);
    const match=options.some(([id])=>id===editing?.target);
    const target=match?editing.target:options[0]?.[0];
    const draft=editing=match ? editing : {group:active,target};
    const card=element('section',null,{class:'dr-card dr-editor',tabindex:-1,'aria-label':'Edit your fork'});
    const title=element('div',null,{class:'dr-editor-heading'},[heading('Edit your fork')]);
    for (const [id,label] of adds) {
      if (id!==target) title.append(button(label,()=>chooseObject(active,id)));
    }
    const chooser=element('div',null,{class:'dr-editor-pick'},[
      field('Edit',select('edit-group',groups,active,value=>chooseObject(value))),
    ]);
    if (options.length) chooser.append(field('Object',select('edit-target',options,target,value=>chooseObject(active,value))));
    card.append(title,chooser);
    if (!options.length) {
      card.append(element('p','There’s nothing of this type to edit on this floor.',{class:'dr-subtle'}));
      return card;
    }
    const row=rows.find(item=>item.id===target);
    const form=element('form',null,{class:'dr-edit-form'});
    const fields=element('div',null,{class:'dr-dimensions'});
    const values={}, originals={};
    const newObjectId=row?.id ?? (draft.newId??=makeId());
    draft.afterSave={group:active,target:newObjectId};
    const rounded=value=>Number.isFinite(value)?Number(value.toFixed(2)):'';
    function number(name,label,value,{minimum,step='any'}={}) {
      const input=element('input',null,{type:'number',name,step,min:minimum,required:'','data-focus':name,inputmode:'decimal'});
      originals[name]=value;
      input.value=rounded(value);
      fields.append(field(label,input));
      values[name]=input;
      return input;
    }
    function choice(name,label,items,value,change) {
      const input=select(name,items,value,change);
      fields.append(field(label,input));
      values[name]=input;
      return input;
    }
    // Keep the exact source precision for fields the visitor didn't change.
    const read=name=>values[name].value===defaults[name]?originals[name]:values[name].valueAsNumber;
    const numeric = (...names)=>Object.fromEntries(names.map(name=>[name,read(name)]));
    const xy = (x,y)=>[read(x),read(y)];
    const additional=[];
    let operation;
    let removal;
    const putPoint=(label,hint,apply)=>{
      const picking=pickTarget?.label===label;
      const assign=(coordinates,hit)=>{
        const position=apply(coordinates,hit);
        if (position===false) return;
        pickedPoint=position??coordinates;
        pickTarget=null;
        update();
        feedback(draft.dirty?'Position set. Save the edit to keep it in your fork.':'Position unchanged.');
        render();
        revealEditor();
      };
      // Switching comparison modes rebuilds this form. Rebind the picker
      // to the current inputs, including incomplete coordinates.
      if (picking) pickTarget.assign=assign;
      additional.push(button(label,()=>{
        pickTarget=picking?null:{label,hint,assign};
        if (mode==='before' || mode==='changes') mode='after';
        activeChange=undefined;
        fit='floor';
        feedback();
        render();
        if (!picking) root.querySelector('.dr-plan-grid').scrollIntoView({block:'center'});
      },{pressed:picking}));
    };

    if (active==='instances') {
      const room = allRooms.find(item=>item.id===row?.roomId)??allRooms[0];
      if (!row) choice('assetRevision','Furniture',floorAssets.map(asset=>[asset.id,recordLabel(asset,'Furniture')]),'');
      choice('roomId','Room',[...roomNames],room?.id);
      number('xMm','Room X (mm)',row?.xMm);
      number('yMm','Room Y (mm)',row?.yMm);
      if (row) number('zMm','Height (mm)',row.zMm);
      number('yawDeg','Rotation (°)',row?.yawDeg??0);
      putPoint('Pick position on plan','Choose a position in a room on the plan.',([x,y],hit)=>{
        const chosen=hit('rooms');
        if (chosen) values.roomId.value=chosen.id;
        const selectedRoom=allRooms.find(item=>item.id===values.roomId.value);
        const [roomX,roomY]=levelToRoom(selectedRoom,[x,y]).map(Math.round);
        values.xMm.value=roomX;
        values.yMm.value=roomY;
      });
      additional.push(button('Rotate 90°',()=>{
        values.yawDeg.value=rounded((values.yawDeg.valueAsNumber||0)+90);
        values.yawDeg.dispatchEvent(new Event('input',{bubbles:true}));
      }));
      operation=()=>{
        const pose={roomId:values.roomId.value,...numeric('xMm','yMm','yawDeg')};
        if (row) return {type:'move_furniture',id:row.id,pose:{...pose,...numeric('zMm')}};
        const asset=floorAssets.find(item=>item.id===values.assetRevision.value);
        const zMm=floorAnchorZ(asset);
        return {type:'place_furniture',instance:{id:newObjectId,assetRevision:asset.id,zMm,...pose}};
      };
      if (row) removal=()=>edit([{type:'remove_furniture',id:row.id}]);
    }

    if (active==='walls') {
      if (!row) choice('roomId','Room',[...roomNames],'');
      number('startX','Start X (mm)',row?.startMm?.[0]);
      number('startY','Start Y (mm)',row?.startMm?.[1]);
      number('endX','End X (mm)',row?.endMm?.[0]);
      number('endY','End Y (mm)',row?.endMm?.[1]);
      number('heightMm','Height (mm)',row?.heightMm??2400,{minimum:1});
      number('thicknessMm','Thickness (mm)',row?.thicknessMm??100,{minimum:1});
      for (const [label,x,y] of [['Pick start','startX','startY'],['Pick end','endX','endY']]) {
        putPoint(label,'Choose the '+(x==='startX'?'start':'end')+' of the wall on the plan.',([px,py])=>{
          values[x].value=px;
          values[y].value=py;
        });
      }
      operation=()=>{
        const wall={startMm:xy('startX','startY'),endMm:xy('endX','endY'),...numeric('heightMm','thicknessMm')};
        if (row) return {type:'resize_wall',id:row.id,...wall};
        return {type:'add_wall',id:newObjectId,levelId,roomIds:[values.roomId.value],...wall};
      };
      if (row) removal=()=>edit([{type:'remove_wall',id:row.id}]);
    }

    if (active==='openings') {
      const kind=row?.kind??(target==='new-window'?'window':'door');
      if (!row) choice('wallId','Wall',[...wallNames],'');
      number('offsetMm','Offset (mm)',row?.offsetMm??0,{minimum:0});
      number('sillMm','Sill (mm)',row?.sillMm??(kind==='window'?850:0),{minimum:0});
      number('widthMm','Width (mm)',row?.widthMm??800,{minimum:1});
      number('heightMm','Height (mm)',row?.heightMm??(kind==='window'?1050:2050),{minimum:1});
      if (kind==='door') {
        choice('doorType','Door type',[['swing','Swing door'],['inline-sliding','Inline sliding door']],row?.doorType??'swing');
      }
      const prompt='Choose the center of the '+kind+' on '+(row?wallNames.get(row.wallId):'a wall')+'.';
      putPoint('Pick position on plan',prompt,([x,y],hit)=>{
        const wall=hit('walls');
        if (!wall || (row && wall.id!==row.wallId)) {
          feedback(prompt,true);
          return false;
        }
        if (!values.widthMm.reportValidity()) return false;
        if (!row) values.wallId.value=wall.id;
        const [[ax,ay],[bx,by]]=wall.points;
        const length=Math.hypot(bx-ax,by-ay);
        const center=((x-ax)*(bx-ax)+(y-ay)*(by-ay))/length;
        const width=read('widthMm');
        const offset=Math.max(0,Math.min(Math.floor(length-width),Math.round(center-width/2)));
        values.offsetMm.value=offset;
        const fraction=(offset+width/2)/length;
        return [ax+fraction*(bx-ax),ay+fraction*(by-ay)];
      });
      operation=()=>{
        const opening=numeric('offsetMm','sillMm','widthMm','heightMm');
        if (values.doorType?.value==='inline-sliding') opening.doorType='inline-sliding';
        else if (row?.doorType) opening.doorType=null;
        if (row) return {type:'edit_opening',id:row.id,...opening};
        return {type:kind==='window'?'add_window':'add_door',id:newObjectId,wallId:values.wallId.value,...opening};
      };
      if (row) removal=()=>edit([{type:'remove_opening',id:row.id}]);
    }

    if (active==='rooms') {
      const area=element('textarea',null,{rows:4,required:'','data-focus':'room-vertices',spellcheck:'false'});
      values.vertices=area;
      const points=row.polygonMm??[];
      const lines=points.map(point=>point.map(rounded).join(', '));
      const byLine=new Map(lines.map((line,index)=>[line,points[index]]));
      area.value=lines.join('\n');
      form.append(field('Room vertices (X, Y in mm, one pair per line)',area));
      operation=()=>{
        const polygonMm=area.value.trim().split(/\n+/).map((line,i)=>{
          const pair=line.trim().split(/[,\s]+/).map(Number);
          // Preserve unchanged points even after a line is inserted or removed.
          const key=pair.join(', ');
          const source=key===lines[i]?points[i]:byLine.get(key)??points[i];
          return pair.map((value,j)=>rounded(source?.[j])===value?source[j]:value);
        });
        if (polygonMm.length<3 || polygonMm.some(points=>points.length!==2 || !points.every(Number.isFinite))) {
          throw Error('Enter at least three X, Y coordinates, one pair per line.');
        }
        return {type:'set_room_footprint',id:row.id,polygonMm};
      };
    }
    if (additional.length) form.append(element('div',null,{class:'dr-actions dr-pick-actions'},additional));
    if (fields.childElementCount) form.append(fields);
    const save=element('button','Save edit',{type:'submit',class:'dr-primary','data-focus':'save-edit'});
    const discard=button('Discard edit',()=>{
      editing={group:active,target:row?.id};
      pickTarget=null;
      pickedPoint=null;
      feedback();
      render();
      revealEditor();
    });
    const actions=element('div',null,{class:'dr-actions dr-edit-actions'},[save,discard]);
    const status=element('span',null,{class:'dr-edit-status',role:'status'});
    title.firstElementChild.after(status);
    let remove;
    let confirmRemoval;
    if (removal) {
      const affected=active==='walls'?groupList(state,'openings').filter(item=>item.wallId===row.id).length:0;
      const name=options.find(([id])=>id===target)[1];
      const message='Remove '+name+(affected?' and '+count(affected,'opening'):'')+' from your fork?';
      const cancel=button('Cancel',()=>{
        confirmRemoval.hidden=true;
        remove.focus();
      });
      confirmRemoval=element('div',null,{class:'dr-remove-confirm',hidden:''},[
        element('p',message),element('div',null,{class:'dr-actions'},[
          cancel,button('Confirm removal',removal,{className:'dr-danger'}),
        ]),
      ]);
      remove=button('Remove',()=>{
        confirmRemoval.hidden=false;
        cancel.focus();
      },{className:'dr-danger'});
      actions.append(remove);
    }
    form.append(actions);
    if (confirmRemoval) form.append(confirmRemoval);

    const fieldsSnapshot=()=>Object.fromEntries(Object.entries(values).map(([name,input])=>[name,input.value]));
    const defaults=fieldsSnapshot();
    for (const [name,value] of Object.entries(draft.values??{})) values[name].value=value;
    function update() {
      draft.values=fieldsSnapshot();
      draft.dirty=Object.keys(defaults).some(name=>draft.values[name]!==defaults[name]);
      save.disabled=!!row&&!draft.dirty;
      discard.hidden=!draft.dirty;
      if (remove) {
        remove.hidden=draft.dirty;
        confirmRemoval.hidden=true;
      }
      draft.next=undefined;
      if (draft.dirty && Object.values(values).every(input=>input.validity.valid)) {
        try {
          const change=operation();
          draft.next={...row,...(change.pose??change.instance??change)};
        } catch { /* Show incomplete room coordinates on submit. */ }
      }
      status.textContent=draft.dirty?'Unsaved edit':'';
    }
    update();
    form.addEventListener('input',()=>{
      pickedPoint=null;
      feedback();
      update();
      redraw();
    });
    form.addEventListener('submit',event=>{
      event.preventDefault();
      if (save.disabled) return;
      try { void edit([operation()]); }
      catch (error) { feedback(error.message,true); }
    });
    card.append(form);
    return card;
  }

  function submitPanel() {
    const label=request?'Resubmit proposal':'Submit proposal';
    const title=inputText('request-title',forkTitle,value=>{forkTitle=value;},{required:true});
    title.placeholder='What would you like to change?';
    const body=multiline('request-description',description,value=>{description=value;},true);
    body.placeholder='Explain why this would work better.';
    const form=element('form',null,{},[
      field('Title',title),field('Description',body),
      element('p','Send '+count(preview.changes.length,'change')+' to the homeowner for review. The home stays unchanged until they merge.',{class:'dr-subtle'}),
      element('div',null,{class:'dr-actions'},[
        element('button',label,{type:'submit',class:'dr-primary','data-focus':'submit-request'}),
        button('Change selection',continueEditing),
      ]),
    ]);
    form.addEventListener('submit',submitRequest);
    return element('section',null,{class:'dr-card dr-submit'},[heading('Describe your idea'),form]);
  }

  function forkPage() {
    const draft=preview ?? fork;
    const total=fork.changes.length;
    const controls=[];
    if (preview) controls.push(button('Continue editing',continueEditing));
    else if (total) controls.push(button('Choose changes ('+selected.size+' of '+total+')',()=>reveal('.dr-change-list'),{className:'dr-choose'}));
    if (request) controls.push(button('View proposal',()=>openRequest(request.requestId)));
    const existing=requests.filter(entry=>entry.forkId===fork.forkId);
    const title=preview?'Review your proposal':request?'Revise your proposal':existing.length?'New proposal from your fork':'Your design fork';
    const detail=preview
      ? 'The homeowner will see '+preview.changes.length+' of '+total+' changes.'+
        (total>preview.changes.length?' The rest stay private in your fork.':'')
      : total?count(total,'saved change')+' · Only you can see this fork. Choose which changes to propose.'
        :'This is your private copy. Edit the plan, then choose what to share.';
    const board=plan(draft,{label:preview?'Selected changes preview':'Fork plan',editable:!preview});
    const side=element('div',null,{class:'dr-col'});
    if (preview) {
      side.append(changeList(preview,false),submitPanel());
    } else {
      side.append(editPanel());
      if (total) {
        const changes=changeList(fork,true);
        changes.append(element('div',null,{class:'dr-selection-next'},[
          element('p',selected.size?'Only checked changes will appear in the preview.':'Select at least one change to preview.',{class:'dr-subtle'}),
          button('Preview selected changes',openPreview,{disabled:!selected.size,className:'dr-primary'}),
        ]));
        side.append(changes);
      }
    }
    const lastFeedback=request?.status==='changes_requested' && request.comments?.findLast(item=>item.author==='Owner');
    return [
      header(title,request?'Revising “'+request.title+'”. '+detail:detail,controls),
      ...(!request && existing.some(canRevise)?[element('aside',null,{class:'dr-owner-message'},[
        heading('This will create a separate proposal',3),
        ...existing.filter(canRevise).map(entry=>button('View existing proposal · '+entry.title,()=>openRequest(entry.requestId))),
      ])]:[]),
      ...(!preview && lastFeedback?[element('aside',null,{class:'dr-owner-message'},[
        heading('Feedback from the homeowner',3),element('p',lastFeedback.message),
      ])]:[]),
      element('div',null,{class:'dr-grid dr-fork-grid'},[board,side]),
    ];
  }

  function discussion() {
    const section=element('section',null,{class:'dr-card dr-discussion'},[heading('Discussion')]);
    if (request.comments?.length) {
      const notes=request.comments.map(item=>element('li',null,{},[
        element('strong',item.author),
        ...(item.version?[element('span','Version '+item.version,{class:'dr-version'})]:[]),
        element('p',item.message),
      ]));
      section.append(element('ul',null,{},notes));
    } else section.append(element('p','No comments yet.',{class:'dr-subtle'}));
    const earlier=request.submissions?.filter(item=>item.version<request.version);
    if (earlier?.length) {
      section.append(element('details',null,{class:'dr-submissions'},[
        element('summary','Earlier versions ('+earlier.length+')'),
        ...earlier.reverse().map(item=>element('div',null,{},[
          heading('Version '+item.version+' · '+item.title,3),
          element('p',item.description),
          element('p',count(item.changes.length,'change'),{class:'dr-subtle'}),
        ])),
      ]));
    }
    const contributor=forks.some(item=>item.forkId===request.forkId);
    const open=['open','changes_requested'].includes(request.status);
    if (open && (owner||contributor)) {
      const form=element('form');
      const input=multiline('review-message',comment,value=>{comment=value;});
      if (confirmDecline&&owner) {
        const fields=decisionFields(decision);
        section.append(element('div',null,{class:'dr-close-confirm'},[
          heading('Decline this proposal?',3),
          element('p','The home stays unchanged. Only your comment will appear in the discussion.'),
          field('Comment to contributor (optional)',input),
          fields,
          element('div',null,{class:'dr-actions'},[
            button('Confirm decline',()=>{
              const notes=readDecision(fields);
              if (notes) void review('decline',notes);
            },{className:'dr-danger'}),
            button('Cancel',()=>{confirmDecline=false;refocus='Decline proposal';render();}),
          ]),
        ]));
        return section;
      }
      const post=element('button','Comment',{type:'submit','data-focus':'comment'});
      const controls=[post];
      if (owner) {
        controls.push(button('Request changes',()=>{
          if (!comment.trim()) {
            feedback('Write a comment about the changes you’d like.',true);
            input.focus();
            return;
          }
          void review('request_changes');
        }));
        controls.push(button('Decline proposal',()=>{
          confirmDecline=true;
          decision={};
          destination='.proposal-decision [name="summary"]';
          render();
        },{className:'dr-danger'}));
      }
      form.append(field('Comment',input),element('div',null,{class:'dr-actions'},controls));
      form.addEventListener('submit',event=>{
        event.preventDefault();
        if (comment.trim()) void review('comment');
        else { feedback('Write a comment before posting.',true); input.focus(); }
      });
      section.append(form);
    }
    return section;
  }

  function ownerReview() {
    const panel=element('section',null,{class:'dr-card dr-review'},[heading('Accept this proposal?')]);
    if (merge) {
      panel.append(element('p','Accepting applies '+count(merge.changes.length,'change')+' to your current home. The public snapshot stays the same until you publish again.'));
      if (merge.previewUrl) {
        const url=new URL(merge.previewUrl,location.origin);
        if ((url.origin===location.origin || url.protocol==='https:') && !url.username && !url.password) {
          panel.append(element('a','Open exact 3D preview',{href:url.href,target:'_blank',rel:'noopener'}));
        }
      }
      const fields=decisionFields(decision);
      panel.append(fields,element('div',null,{class:'dr-actions'},[
        button('Accept and merge',()=>{
          const notes=readDecision(fields);
          if (notes) void accept(notes);
        },{key:'confirm-merge',className:'dr-primary',disabled:!merge.changes.length}),
        button('Back to proposal',()=>{merge=undefined;resetView(request);feedback();render();}),
      ]));
    }
    return panel;
  }

  function requestPage() {
    const data=merge??request;
    const controls=[];
    if (!merge && request.comments?.length) controls.push(button(
      request.status==='changes_requested'?'Read feedback':'Discussion ('+request.comments.length+')',
      ()=>reveal('.dr-discussion'),
    ));
    if (canRevise(request) && forks.some(item=>item.forkId===request.forkId)) {
      controls.push(button('Revise your fork',()=>openFork(request.forkId,request),{className:'dr-primary'}));
    }
    if (owner && request.status==='open' && !merge) {
      controls.push(button('Prepare merge preview',prepare,{className:'dr-primary'}));
    }
    const board=plan(data,{label:merge?'Merge preview':'Proposed design comparison'});
    const side=element('div',null,{class:'dr-col'},[changeList(data,false)]);
    if (owner&&merge) side.append(ownerReview());
    else side.append(discussion());
    return [
      header(request.title,request.description||null,controls),
      element('div',null,{class:'dr-grid dr-request-grid'},[board,side]),
    ];
  }

  function render() {
    const focus=refocus??document.activeElement?.dataset.focus;
    refocus=null;
    cleanResize();
    cleanResize=()=>{};
    if (!publication) return;
    const next=element('div',null,{class:'dr-page'},fork?forkPage():request?requestPage():overview());
    page.replaceWith(next);
    page=next;
    if (destination) {
      reveal(destination);
      destination=undefined;
    } else if (focus) [...root.querySelectorAll('[data-focus]')].find(node=>node.dataset.focus===focus)?.focus({preventScroll:true});
  }

  const ready=run(async()=>{
    publication=await call('get_public_design',{});
    await refreshLists();
    const forkId=selection.get('forkId');
    const requestId=selection.get('requestId');
    const initial=requestId?await call('get_fork_proposal',{requestId}):undefined;
    if (forkId && signedIn) showFork(await call('get_design_fork',{forkId}),initial);
    else if (initial) showRequest(initial);
  });

  return {ready,destroy(){cleanResize();root.remove();}};
}
