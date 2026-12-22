import { createCollaboration } from './collaboration-transport.mjs';
import { COLLABORATION_PROTOCOL_VERSION, REVIEW_NAME_MAX_LENGTH } from '../shared/collaboration-protocol.mjs';

export function mountSharedReview({host,tools,stage,revisionId,branch='main',getParams,navigate,furniture,navigation,roomsApi='/api/rooms',accountName}) {
  const panel=document.createElement('details'), title=document.createElement('summary');
  title.textContent='Collaborate';panel.append(title);
  const name=document.createElement('input');name.placeholder='Your name';name.setAttribute('aria-label','Your name');name.maxLength=REVIEW_NAME_MAX_LENGTH;
  let defaultName = accountName?.value ?? '';
  let followsAccountName = true;
  name.value = defaultName;
  name.addEventListener('input', () => { followsAccountName = name.value === defaultName; });
  function updateName() {
    defaultName = accountName.value;
    // An edit in Collaborate applies to this review.
    if (followsAccountName) name.value = defaultName;
  }
  accountName?.addEventListener('change', updateName);
  const action=document.createElement('button'),steer=document.createElement('button'),link=document.createElement('input'),status=document.createElement('output');
  status.setAttribute('aria-live','polite');
  const invitation=new URLSearchParams(location.hash.slice(1));
  action.textContent=invitation.has('token')?'Join review':'Start review';
  steer.textContent='Take control';steer.hidden=true;
  link.readOnly=true;link.hidden=true;link.setAttribute('aria-label','Review invitation');
  const copy=document.createElement('button');copy.type='button';copy.textContent='Copy invite';copy.hidden=true;
  copy.onclick=async()=>{try{await navigator.clipboard.writeText(link.value);status.textContent='Invitation copied.';}catch{link.select();}};
  panel.append(name,action,steer,link,copy,status);tools.append(panel);
  if (invitation.has('token')) {
    panel.open = true;
    (name.value ? action : name).focus();
  }
  let connection, peers,credentials, applying=false, latest, lastView, lastSent=0,flow=0;
  const markers=new Map(),pointers=new Map();
  const snapshot=()=>({revision:revisionId,query:getParams().toString(),pose:stage.readPose(),sheetView:navigation?.readSheetView(),draft:furniture?.sharedDraft()});
  function publish() {
    if(applying||!connection||!peers?.peerId||peers.lease?.peerId!==peers.peerId)return;
    const view=snapshot();let encoded=JSON.stringify(view);
    if(encoded.length>15500 && view.draft){
      status.textContent='This layout is too large to share live. Camera and pointer sharing are available.';
      delete view.draft;encoded=JSON.stringify(view);
    }
    if(encoded===lastView || encoded.length>15500)return;
    if(connection.sendSnapshot(view))lastView=encoded;
  }
  async function receive(view) {
    if(!view || view.revision!==revisionId || typeof view.query!=='string')return;
    latest=view;
    if(applying)return;
    applying=true;
    try {
      while(latest){
        const next=latest, session=connection;latest=null;
        if(next.query!==getParams().toString())await navigate(new URLSearchParams(next.query));
        if(session!==connection || !connection)return;
        if(next.draft && furniture) {
          const incoming=JSON.stringify(next.draft);
          if(incoming!==JSON.stringify(furniture.sharedDraft()))await furniture.receiveDraft(next.draft);
        }
        if(session!==connection)return;
        if(next.sheetView)navigation?.applySheetView(next.sheetView);
        else stage.applyPose(next.pose);
        for(const [id,point] of pointers)cursor(point,id);
      }
    }catch(error){status.textContent=error.message;}finally{applying=false;}
  }
  function cursor(sample,id){
    if(sample.visible)pointers.set(id,sample);else pointers.delete(id);
    let marker=markers.get(id);
    if(!sample.visible || sample.space!==getParams().get('scope')){marker?.remove();markers.delete(id);return;}
    if(!marker){marker=document.createElement('span');marker.className='review-pointer';host.append(marker);markers.set(id,marker);}
    const box=host.getBoundingClientRect(),sheet=navigation?.readSheetView();
    const point=sample.world && (sheet ? navigation.projectSheetWorld(sample.world) : stage.project(sample.world));
    if(sample.world && !point){marker.hidden=true;return;}
    const x=point?point.x-box.left:Number(sample.x)*box.width, y=point?point.y-box.top:Number(sample.y)*box.height;
    if(![x,y].every(Number.isFinite)){marker.hidden=true;return;}
    marker.hidden=false;marker.style.left=x+'px';marker.style.top=y+'px';
    marker.textContent=peers?.peers.find(p=>p.id===id)?.name??'Guest';
  }
  function pointer(e) {
    if(!connection||performance.now()-lastSent<40)return;lastSent=performance.now();
    const r=host.getBoundingClientRect(),sheet=navigation?.readSheetView();
    const world=sheet?navigation.sheetRaycast(e.clientX,e.clientY):
      e.target.tagName==='CANVAS'?stage.raycast(e.clientX,e.clientY):null;
    if(!r.width || !r.height)return;
    connection.sendCursor({visible:true,space:getParams().get('scope'),world,
      x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))});
  }
  function leavePointer(){connection?.sendCursor({visible:false});}
  function stop(){
    ++flow;const old=connection;connection=null;old?.stop();credentials=undefined;latest=null;lastView=null;
    for(const marker of markers.values())marker.remove();markers.clear();pointers.clear();steer.hidden=link.hidden=copy.hidden=true;
    action.textContent=invitation.has('token')?'Join review':'Start review';status.textContent='';
  }
  action.onclick=async()=>{
    if(connection){stop();return;}
    const displayName = name.value.trim();
    if (!displayName) { name.focus(); return; }
    const generation=++flow;action.disabled=true;
    try{
      if(invitation.has('room')&&invitation.has('token'))credentials={room:invitation.get('room'),token:invitation.get('token')};
      else {
        const result=await fetch(roomsApi,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
          revision:revisionId,branch,protocolVersion:COLLABORATION_PROTOCOL_VERSION,view:snapshot()})});
        if(!result.ok)throw Error('Could not start review ('+result.status+').');
        credentials=await result.json();
      }
      if(flow!==generation)return;
      const invite=new URL(location.href);invite.searchParams.set('revision',revisionId);
      if(branch!=='main')invite.searchParams.set('branch',branch);
      invite.hash=new URLSearchParams({room:credentials.room,token:credentials.token});
      link.value=invite.href;link.hidden=copy.hidden=false;link.onclick=()=>link.select();
      const ws=new URL(roomsApi.replace(/\/$/,'')+'/ws',location.href); ws.protocol=ws.protocol==='https:'?'wss:':'ws:';
      connection=createCollaboration({...credentials,revision:revisionId,name:displayName,signalingUrl:ws.href,
        onSnapshot:receive,onCursor:cursor,onState:next=>{
          peers=next;steer.disabled=!next.peerId || Boolean(next.lease&&next.lease.peerId!==next.peerId);
          steer.textContent=next.peerId&&next.lease?.peerId===next.peerId?'Release control':'Take control';
          const driver=next.lease?.peerId;
          const label=driver===next.peerId?'You are steering':next.peers.find(p=>p.id===driver)?.name;
          const guests=next.peers.map(p=>p.name).join(', ');
          status.textContent=[guests,label && (driver===next.peerId?label:label+' is steering')].filter(Boolean).join(' · ');if(next.lease?.peerId===next.peerId)publish();
          for(const [id,marker] of markers)if(!next.peers.some(p=>p.id===id)){marker.remove();markers.delete(id);pointers.delete(id);}
        },onStatus:result=>{if(result.fatal)stop();if(result.message)status.textContent=result.message;}});
      connection.start();steer.hidden=false;action.textContent='Leave review';
    }catch(error){stop();status.textContent=error.message;}finally{action.disabled=false;}
  };
  steer.onclick=()=>{if(peers?.lease?.peerId===peers?.peerId)connection?.releaseControl();else connection?.requestControl();};
  host.addEventListener('pointermove',pointer);host.addEventListener('pointerleave',leavePointer);
  function frame(){publish();for(const [id,point] of pointers)cursor(point,id);}
  host.addEventListener('turnkey:sheet-view',frame);
  const off=stage.onFrame(frame);
  return {
    publish,
    dispose() {
      stop();
      off();
      accountName?.removeEventListener('change', updateName);
      host.removeEventListener('turnkey:sheet-view', frame);
      host.removeEventListener('pointermove', pointer);
      host.removeEventListener('pointerleave', leavePointer);
      panel.remove();
    },
  };
}
