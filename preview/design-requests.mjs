import {drawRequestPlan,wallsOnLevel} from './design-request-plan.mjs';
import {floorAnchorZ,footprintDimensions,levelToRoom} from './review-geometry.mjs';

const statuses = {open:'Open',changes_requested:'Changes requested',closed:'Closed',merged:'Merged'};
const kinds = {added:'Added',removed:'Removed',modified:'Changed'};
const count = (n,word) => n+' '+word+(n===1?'':'s');
const makeId = () => crypto.randomUUID();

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
  let redraw=()=>{}, cleanResize=()=>{}, refocus=null, filter='all', selectionHonored=true;
  let spatial=false, camera={};
  const retries=new Map();
  const selection=new URLSearchParams(location.search);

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
    root.setAttribute('aria-busy','true');
    feedback('Working…');
    let succeeded=false;
    try {
      await work();
      succeeded=true;
      feedback(message);
    } catch (error) {
      feedback(error?.message || 'We couldn’t complete this action. Try again.',true);
    } finally {
      pending=false;
      root.removeAttribute('aria-busy');
      if (succeeded || !keepForm) render();
    }
  }

  async function refreshLists() {
    if (!signedIn) return;
    const [nextRequests,nextForks]=await Promise.all([
      call('list_design_requests',{}),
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
    selectionHonored=true;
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
    forkTitle=request?.title??'';
    description=request?.description??'';
    selected=new Set(resubmission?.changes.map(change=>change.id)??value.changes.map(change=>change.id));
    resetView(value);
    changeUrl({forkId:value.forkId,...(resubmission?{requestId:resubmission.requestId}:{})});
  }

  function showHome() {
    fork=undefined;
    request=undefined;
    resetView();
    changeUrl({});
    feedback();
    render();
  }

  function openFork(id,resubmission) {
    return run(async()=>showFork(await call('get_design_fork',{forkId:id}),resubmission));
  }

  function openRequest(id) {
    return run(async()=>showRequest(await call('get_design_request',{requestId:id})));
  }

  function forkDesign() {
    return run(async()=>{
      const value=await action('fork_design',{publicationId:publication.publicationId});
      showFork(value);
      await refreshLists();
    },'Your fork is ready.');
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
      selected=new Set(fork.changes.filter(change=>includeAll || selected.has(change.id) || !previousIds.has(change.id)).map(change=>change.id));
      preview=undefined;
      selectionHonored=true;
      filter='all';
      pickTarget=null;
      pickedPoint=null;
    },'Change saved to your fork.',{keepForm:true});
  }

  function setChangeSelection(id,checked) {
    if (checked) selected.add(id);
    else selected.delete(id);
    preview=undefined;
    selectionHonored=false;
    feedback();
    render();
  }

  function openPreview() {
    return run(async()=>{
      preview=await call('preview_design_request',{forkId:fork.forkId,expectedVersion:fork.version,changeIds:[...selected]});
      selectionHonored=true;
      activeChange=undefined;
      editing=null;
      levelId=preview.changes.find(change=>change.levelId)?.levelId;
      mode='overlay';
    },'Previewing the selected changes.');
  }

  function submitRequest(event) {
    event.preventDefault();
    return run(async()=>{
      const changeIds=fork.changes.filter(change=>selected.has(change.id)).map(change=>change.id);
      const result=await action('submit_design_request',{
        forkId:fork.forkId,expectedVersion:fork.version,changeIds,title:forkTitle.trim(),description:description.trim(),
        ...(request?{requestId:request.requestId,expectedRequestVersion:request.version}:{}),
      });
      showRequest(result);
      await refreshLists();
    },'Design request submitted.');
  }

  function review(actionName) {
    return run(async()=>{
      request=await action('review_design_request',{
        requestId:request.requestId,expectedRequestVersion:request.version,action:actionName,message:comment.trim(),
      });
      comment='';
      merge=undefined;
      await refreshLists();
    },actionName==='comment'?'Comment posted.':actionName==='close'?'Request closed.':'Changes requested.');
  }

  function prepare() {
    return run(async()=>{
      merge=await call('prepare_design_merge',{requestId:request.requestId,expectedRequestVersion:request.version});
      activeChange=undefined;
      levelId=merge.changes.find(change=>change.levelId)?.levelId;
      mode='overlay';
      refocus='confirm-merge';
    },'The merge preview is ready to review.');
  }

  function accept() {
    return run(async()=>{
      request=await action('merge_design_request',{
        requestId:request.requestId,expectedRequestVersion:request.version,expectedHeadRevisionId:merge.headRevisionId,reviewId:merge.reviewId,
      });
      merge=undefined;
      [publication]=await Promise.all([call('get_public_design',{}),refreshLists()]);
    },'The approved changes are now in the home design.');
  }

  function homeLink() {
    const href=host.dataset.homeUrl;
    return href?element('a','House viewer',{href,class:'dr-home-link'}):null;
  }

  function header(title, detail, controls=[]) {
    const links=[];
    if (host.dataset.brandLogo) {
      links.push(element('a',null,{href:'/',class:'dr-brand'},[
        element('img',null,{src:host.dataset.brandLogo,alt:'turnkey.place'}),
      ]));
    }
    const viewer=homeLink();
    if (viewer) links.push(viewer);
    if (fork || request) links.push(button('Design requests',showHome,{className:'dr-crumb'}));
    const crumb=links.length?element('nav',null,{'aria-label':'Design request navigation',class:'dr-crumbs'},links):null;
    const block=element('div',null,{class:'dr-page-title'},[heading(title,1)]);
    if (detail) block.append(element('p',detail));
    if (request&&!fork) block.append(statusBadge(request.status));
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
      const label=publication.publicationId?'Publish current design':'Publish design';
      actions.push(button(label,()=>{
        confirmPublish=!confirmPublish;
        render();
      },{pressed:confirmPublish,className:publication.publicationId?'':'dr-primary'}));
    }
    return actions;
  }

  function publishPanel() {
    return element('section',null,{class:'dr-card dr-publish'},[
      heading('Publish a forkable snapshot',2),
      element('p','Anyone can view and fork this revision’s room names, measured geometry, openings and furniture layout. Publish when you’re ready to share those details.'),
      element('div',null,{class:'dr-actions'},[
        button('Publish snapshot',publish,{className:'dr-primary'}),
        button('Cancel',()=>{confirmPublish=false;render();}),
        ...(publication.publicationId?[button('Withdraw snapshot',unpublish,{className:'dr-danger'})]:[]),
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
    const descriptionText=publication?.publicationId?'Make a copy of the published design, try your changes and send them to the owner for review.'
      :'There’s no published design for this home.';
    const children=[
      header('Design requests',descriptionText,publicationControls()),
      ...(confirmPublish&&owner?[publishPanel()]:[]),
    ];
    const panels=element('div',null,{class:'dr-overview-panels'});
    if (publication?.state) panels.append(plan({base:publication.state,state:publication.state,changes:[]},{label:'Published design',baseline:true}));
    panels.append(listing('Requests',requests,item=>{
      const row=button(item.title,()=>openRequest(item.requestId),{key:'request-'+item.requestId,className:'dr-list-row'});
      row.append(statusBadge(item.status));
      return row;
    },'No design requests yet.'));
    if (signedIn) panels.append(listing('Your forks',forks,item=>{
      const title=item.title || ('Fork · '+String(item.forkId).slice(0,8));
      const row=button(title,()=>openFork(item.forkId),{key:'fork-'+item.forkId,className:'dr-list-row'});
      row.append(element('span',item.version===1?'New fork':'Version '+item.version,{class:'dr-subtle'}));
      return row;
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
    if (level) levelId=level;
    activeChange=activeChange===change.id?undefined:change.id;
    refocus='change-'+change.id;
    render();
    if (matchMedia('(max-width: 44rem)').matches) {
      root.querySelector('.dr-plan')?.scrollIntoView({block:'start'});
    }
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
        levelId=value;
        activeChange=undefined;
        pickedPoint=null;
        render();
      });
      header.append(field('Level',picker));
    }
    card.append(header);
    if (!baseline) {
      const modes=element('div',null,{class:'dr-segment',role:'group','aria-label':'Plan view'});
      for (const [id,name] of [['overlay','Overlay'],['compare','Side by side'],['before','Before'],['after','After'],['changes','Changes only']]) {
        modes.append(button(name,()=>{mode=id;render();},{pressed:mode===id}));
      }
      card.append(modes);
    }
    if (data.changes.length) {
      const display=element('div',null,{class:'dr-plan-tools'});
      display.append(button(fit==='floor'?'Fit changes':'Fit floor',()=>{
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
    if (spatial&&!editable) {
      card.append(element('p','Existing walls cut away · Drag to rotate · Scroll to zoom',{class:'dr-view-hint'}));
    }
    const grid=element('div',null,{class:'dr-plan-grid'+(mode==='compare'&&!baseline?' dr-compare':'')});
    const layers=mode==='compare'&&!baseline?[['before','Before'],['after','After']]:[[baseline?'after':mode,null]];
    const draws=[], scenes=[];
    for (const [drawing,caption] of layers) {
      const canvas=element('canvas',caption || label,{
        class:'dr-canvas',role:'img','aria-label':caption?caption+' floor plan':label+(editable?' with proposed changes':''),
      });
      if (editable && drawing!=='before') canvas.dataset.editable='true';
      const frame=element('figure',null,{},[canvas]);
      if (caption) frame.prepend(element('figcaption',caption));
      grid.append(frame);
      let planReference;
      const useSpatial=spatial&&!editable&&!baseline;
      canvas.addEventListener('click',event=>{
        if (useSpatial) return;
        if (!planReference) return;
        const bounds=canvas.getBoundingClientRect();
        const point=[event.clientX-bounds.left,event.clientY-bounds.top];
        if (pickTarget) {
          pickedPoint=planReference.unproject(point).map(Math.round);
          pickTarget(pickedPoint);
          pickTarget=null;
          card.classList.remove('dr-picking');
          redraw();
          feedback('Plan coordinates set.');
          return;
        }
        const distance=target=>Math.hypot(point[0]-target.point[0],point[1]-target.point[1]);
        const tag=planReference.tags.filter(mark=>distance(mark)<18).sort((a,b)=>distance(a)-distance(b))[0];
        const hit=tag&&data.changes.find(change=>change.id===tag.id);
        if (hit) chooseChange(hit);
        else if (editable && drawing!=='before') {
          const feature = planReference.features.filter(shape=>shape.group!=='rooms' && distance(shape)<16).sort((a,b)=>distance(a)-distance(b))[0];
          if (feature) {
            editing={group:feature.group,target:feature.id};
            render();
          }
        }
      });
      draws.push(()=>{
        if (useSpatial) return;
        planReference=drawRequestPlan(canvas,{
          ...data,changeNumbers,levelId:visible,selectedId:activeChange,mode:drawing,fit,
          focusedChange:data.changes.find(change=>change.id===activeChange),
          ...(editable?{pick:pickedPoint}:{}),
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
          scene.resize();
        }).catch(error=>{if (card.isConnected) feedback(error.message,true);});
      }
    }
    card.append(grid);
    if (data.changes.length) {
      const legend=element('div',null,{class:'dr-legend','aria-label':'Plan legend'},[
        element('span','Existing',{class:'dr-legend-neutral'}),
        element('span','Previous or removed',{class:'dr-legend-old'}),
        element('span','Added or changed',{class:'dr-legend-new'}),
      ]);
      if (data.changes.some(row=>row.kind==='modified')) legend.append(element('span','Movement',{class:'dr-legend-arrow'}));
      card.append(legend);
    }
    if (activeChange) {
      const change=data.changes.find(row=>row.id===activeChange);
      if (change) card.append(element('p',kinds[change.kind]+' · '+change.title+' — '+change.detail,{class:'dr-plan-note'}));
    }
    redraw=()=>{
      for (const draw of draws) draw();
      for (const scene of scenes) scene.resize();
    };
    const resize=new ResizeObserver(redraw);
    requestAnimationFrame(()=>{
      if (!card.isConnected) return;
      resize.observe(card);
      redraw();
    });
    cleanResize=()=>{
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
      heading('Changes'),
      element('p',changeSummary(data),{class:'dr-subtle'}),
    ]);
    if (!data.changes.length) {
      section.append(element('p',selectable?'Edit an object on the plan to start a design request.':'No layout changes in this comparison.',{class:'dr-empty'}));
      return section;
    }
    if (selectable) {
      const all=data.changes.every(row=>selected.has(row.id));
      const toggle=button(all?'Clear selection':'Select all',()=>{
        selected=new Set(all?[]:data.changes.map(row=>row.id));
        preview=undefined;
        selectionHonored=false;
        render();
      },{key:'select-all'});
      section.append(element('div',null,{class:'dr-change-controls'},[
        element('span',count(selected.size,'change')+' selected',{role:'status'}),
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
    if (filterRooms.size>1) {
      section.append(field('Filter by room',select('room-filter',[['all','All rooms'],...filterRooms],
        filter,value=>{filter=value;render();})));
    }
    for (const [roomId,{name,changes}] of rooms) {
      const visible=filter==='all'||!filterRooms.has(filter) ? changes :
        changes.filter(change=>filter===roomId || change.roomIds?.includes(filter));
      if (!visible.length) continue;
      const rows=visible.map(change=>{
        const number=data.changes.indexOf(change)+1;
        const row=element('li',null,{class:'dr-change-row'+(activeChange===change.id?' dr-active-change':'')});
        if (selectable) {
          const checkbox=element('input',null,{type:'checkbox','aria-label':'Include '+change.title,'data-focus':'select-'+change.id});
          checkbox.checked=selected.has(change.id);
          checkbox.addEventListener('change',()=>setChangeSelection(change.id,checkbox.checked));
          row.append(checkbox);
        }
        const inspect=button(null,()=>chooseChange(change),{key:'change-'+change.id,pressed:activeChange===change.id,className:'dr-inspect'});
        inspect.setAttribute('aria-label','Show change '+number+' on plan: '+change.title);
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

  function editPanel() {
    const state=fork.state;
    const groups=[['instances','Furniture'],['walls','Walls'],['openings','Doors and windows'],['rooms','Room footprints']];
    const active=editing?.group ?? 'instances';
    const roomIds=new Set(groupList(state,'rooms').filter(row=>row.levelId===levelId).map(row=>row.id));
    const wallIds=new Set(wallsOnLevel(state.model,levelId).map(row=>row.id));
    const wallAssets=new Set(groupList(state,'instances').filter(row=>row.wallMount).map(row=>row.assetRevision));
    const floorAssets=(state.catalog?.assets??[]).filter(asset=>footprintDimensions(asset) &&
      !wallAssets.has(asset.id) && ['floor',undefined].includes(asset.placementEnvelope?.support));
    const belongs={
      instances:row=>roomIds.has(row.roomId),
      walls:row=>wallIds.has(row.id),
      openings:row=>wallIds.has(row.wallId),
      rooms:row=>row.levelId===levelId,
    };
    const rows=groupList(state,active).filter(row=>belongs[active](row));
    const optionFor = {
      instances:row=>recordLabel(state.catalog?.assets.find(asset=>asset.id===row.assetRevision)??{},'Furniture'),
      walls:(row,index)=>recordLabel(row,'Wall '+(index+1)),
      openings:(row,index)=>(row.kind==='window'?'Window':'Door')+' '+(index+1),
      rooms:(row,index)=>recordLabel(row,'Room '+(index+1)),
    }[active];
    const options=rows.map((row,index)=>[row.id,optionFor(row,index)]);
    if (active==='instances' && floorAssets.length && roomIds.size) options.push(['new','Place furniture…']);
    if (active==='walls' && roomIds.size) options.push(['new','Add a wall…']);
    if (active==='openings' && wallIds.size) options.push(['new-door','Add a door…'],['new-window','Add a window…']);
    const match=options.some(([id])=>id===editing?.target);
    const target=match?editing.target:options[0]?.[0];
    const card=element('section',null,{class:'dr-card dr-editor'},[heading('Edit your fork')]);
    const setEdit=value=>{
      editing=value;
      pickTarget=null;
      pickedPoint=null;
      render();
    };
    const chooser=element('div',null,{class:'dr-editor-pick'},[
      field('Edit',select('edit-group',groups,active,value=>setEdit({group:value}))),
    ]);
    if (options.length) chooser.append(field('Object',select('edit-target',options,target,value=>setEdit({group:active,target:value}))));
    card.append(chooser);
    if (!options.length) {
      card.append(element('p','There’s nothing of this type to edit on this floor.',{class:'dr-subtle'}));
      return card;
    }
    const row=rows.find(item=>item.id===target);
    const form=element('form',null,{class:'dr-edit-form'});
    const fields=element('div',null,{class:'dr-dimensions'});
    const values={};
    const newObjectId=makeId();
    function number(name,label,value,{minimum,step='any'}={}) {
      const input=element('input',null,{type:'number',name,step,min:minimum,required:'','data-focus':name,inputmode:'decimal'});
      input.value=value??'';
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
    const numeric = (...names)=>Object.fromEntries(names.map(name=>[name,values[name].valueAsNumber]));
    const xy = (x,y)=>[values[x].valueAsNumber,values[y].valueAsNumber];
    const allRooms=groupList(state,'rooms').filter(room=>roomIds.has(room.id));
    const roomOptions=allRooms.map(room=>[room.id,recordLabel(room,'Room')]);
    const additional=[];
    let operation;
    let removal;
    const putPoint=(label,assign)=>{
      additional.push(button(label,()=>{
        pickTarget=assign;
        const card=root.querySelector('.dr-plan');
        card?.scrollIntoView({behavior:'instant',block:'nearest'});
        feedback('Select a point on the plan, or enter the coordinates below.');
        card?.classList.add('dr-picking');
      }));
    };

    if (active==='instances') {
      const room = allRooms.find(item=>item.id===row?.roomId)??allRooms[0];
      if (!row) choice('assetRevision','Furniture',floorAssets.map(asset=>[asset.id,recordLabel(asset,'Furniture')]),'');
      choice('roomId','Room',roomOptions,room?.id);
      number('xMm','Room X (mm)',row?.xMm??0);
      number('yMm','Room Y (mm)',row?.yMm??0);
      if (row) number('zMm','Height (mm)',row.zMm);
      number('yawDeg','Rotation (°)',row?.yawDeg??0);
      putPoint('Pick position on plan',([x,y])=>{
        const selectedRoom=allRooms.find(item=>item.id===values.roomId.value);
        if (!selectedRoom) return;
        const [roomX,roomY]=levelToRoom(selectedRoom,[x,y]).map(Math.round);
        values.xMm.value=roomX;
        values.yMm.value=roomY;
      });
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
      if (!row) choice('roomId','Room',roomOptions,'');
      number('startX','Start X (mm)',row?.startMm?.[0]);
      number('startY','Start Y (mm)',row?.startMm?.[1]);
      number('endX','End X (mm)',row?.endMm?.[0]);
      number('endY','End Y (mm)',row?.endMm?.[1]);
      number('heightMm','Height (mm)',row?.heightMm??2400,{minimum:1});
      number('thicknessMm','Thickness (mm)',row?.thicknessMm??100,{minimum:1});
      for (const [label,x,y] of [['Pick start','startX','startY'],['Pick end','endX','endY']]) {
        putPoint(label,([px,py])=>{values[x].value=px;values[y].value=py;});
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
      const walls=groupList(state,'walls').filter(wall=>wallIds.has(wall.id));
      if (!row) choice('wallId','Wall',walls.map((wall,index)=>[wall.id,recordLabel(wall,'Wall '+(index+1))]),'');
      number('offsetMm','Offset (mm)',row?.offsetMm??0,{minimum:0});
      number('sillMm','Sill (mm)',row?.sillMm??(kind==='window'?850:0),{minimum:0});
      number('widthMm','Width (mm)',row?.widthMm??800,{minimum:1});
      number('heightMm','Height (mm)',row?.heightMm??(kind==='window'?1050:2050),{minimum:1});
      if (kind==='door') {
        choice('doorType','Door type',[['swing','Swing door'],['inline-sliding','Inline sliding door']],row?.doorType??'swing');
      }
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
      area.value=(row.polygonMm??[]).map(point=>point.join(', ')).join('\n');
      form.append(field('Room vertices (X, Y in mm, one pair per line)',area));
      operation=()=>{
        const polygonMm=area.value.trim().split(/\n+/).map(line=>line.trim().split(/[,\s]+/).map(Number));
        if (polygonMm.length<3 || polygonMm.some(points=>points.length!==2 || !points.every(Number.isFinite))) {
          throw Error('Enter at least three X, Y coordinates, one pair per line.');
        }
        return {type:'set_room_footprint',id:row.id,polygonMm};
      };
    }
    form.append(fields);
    if (additional.length) form.append(element('div',null,{class:'dr-actions dr-pick-actions'},additional));
    const actions=element('div',null,{class:'dr-actions'},[element('button','Save edit',{type:'submit',class:'dr-primary','data-focus':'save-edit'})]);
    if (removal) actions.append(button('Remove',removal,{className:'dr-danger'}));
    form.append(actions);
    form.addEventListener('submit',event=>{
      event.preventDefault();
      try { void edit([operation()]); }
      catch (error) { feedback(error.message,true); }
    });
    card.append(form);
    return card;
  }

  function submitPanel() {
    const label=request?'Resubmit request':'Submit request';
    const card=element('section',null,{class:'dr-card dr-submit'},[heading(label)]);
    const form=element('form',null,{},[
      field('Title',inputText('request-title',forkTitle,value=>{forkTitle=value;},{required:true})),
      field('Description',multiline('request-description',description,value=>{description=value;},true)),
    ]);
    if (!selectionHonored && selected.size) form.append(element('p','Preview the selected changes before submitting.',{class:'dr-subtle'}));
    if (!selected.size) form.append(element('p','Select the changes you want the owner to review.',{class:'dr-subtle'}));
    const previewButton=button('Preview selected changes',openPreview,{disabled:!selected.size});
    const submit=element('button',label,{type:'submit',class:'dr-primary','data-focus':'submit-request'});
    submit.disabled=!selected.size || !selectionHonored;
    form.append(element('div',null,{class:'dr-actions'},[previewButton,submit]));
    form.addEventListener('submit',submitRequest);
    card.append(form);
    return card;
  }

  function forkPage() {
    const draft=preview ?? fork;
    const controls=[];
    if (preview) controls.push(button('Continue editing',()=>{
      preview=undefined;
      render();
    }));
    if (request) controls.push(button('View request',()=>openRequest(request.requestId)));
    const prefix=request?'Revise your request':'Your design fork';
    const descriptionText=count(fork.changes.length,'saved change')+(preview?' · Previewing '+count(preview.changes.length,'selected change'):'');
    const children=[header(prefix,descriptionText,controls)];
    const mainColumn=element('div',null,{class:'dr-col'},[
      plan(draft,{label:preview?'Selected changes preview':'Fork plan',editable:!preview,
        changeNumbers:new Map(fork.changes.map((change,index)=>[change.id,index+1]))}),
      ...(!preview?[editPanel()]:[]),
    ]);
    const sideColumn=element('div',null,{class:'dr-col'},[changeList(fork,true),submitPanel()]);
    children.push(element('div',null,{class:'dr-grid'},[mainColumn,sideColumn]));
    return children;
  }

  function discussion() {
    const section=element('section',null,{class:'dr-card dr-discussion'},[heading('Discussion')]);
    if (request.comments?.length) {
      const notes=request.comments.map(item=>element('li',null,{},[
        element('strong',item.author),
        element('p',item.message),
      ]));
      section.append(element('ul',null,{},notes));
    } else section.append(element('p','No comments yet.',{class:'dr-subtle'}));
    const contributor=forks.some(item=>item.forkId===request.forkId);
    const open=['open','changes_requested'].includes(request.status);
    if (open && (owner||contributor)) {
      const form=element('form');
      const input=multiline('review-message',comment,value=>{comment=value;});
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
        controls.push(button('Close request',()=>review('close'),{className:'dr-danger'}));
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
    const panel=element('section',null,{class:'dr-card dr-review'},[heading('Review and merge')]);
    if (merge) {
      panel.append(element('p','Review this comparison against the current accepted design.'),element('div',null,{class:'dr-actions'},[
        button('Approve and merge',accept,{key:'confirm-merge',className:'dr-primary'}),
        button('Back to request',()=>{merge=undefined;render();}),
      ]));
      if (merge.previewUrl) {
        const url=new URL(merge.previewUrl,location.origin);
        if ((url.origin===location.origin || url.protocol==='https:') && !url.username && !url.password) {
          panel.append(element('a','Open exact 3D preview',{href:url.href,target:'_blank',rel:'noopener'}));
        }
      }
    }
    return panel;
  }

  function requestPage() {
    const data=merge??request;
    const controls=[];
    if (request.status==='changes_requested' && forks.some(item=>item.forkId===request.forkId)) {
      controls.push(button('Revise your fork',()=>openFork(request.forkId,request),{className:'dr-primary'}));
    }
    if (owner && request.status==='open' && !merge) {
      controls.push(button('Prepare merge preview',prepare,{className:'dr-primary'}));
    }
    return [
      header(request.title,request.description||null,controls),
      element('div',null,{class:'dr-grid dr-request-grid'},[
        plan(data,{label:merge?'Merge preview':'Proposed design comparison'}),
        ...(owner&&merge?[ownerReview()]:[]),
        changeList(data,false),
        discussion(),
      ]),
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
    if (focus) [...root.querySelectorAll('[data-focus]')].find(node=>node.dataset.focus===focus)?.focus({preventScroll:true});
  }

  const ready=run(async()=>{
    publication=await call('get_public_design',{});
    await refreshLists();
    const forkId=selection.get('forkId');
    const requestId=selection.get('requestId');
    const initial=requestId?await call('get_design_request',{requestId}):undefined;
    if (forkId && signedIn) showFork(await call('get_design_fork',{forkId}),initial);
    else if (initial) showRequest(initial);
  });

  return {ready,destroy(){cleanResize();root.remove();}};
}
