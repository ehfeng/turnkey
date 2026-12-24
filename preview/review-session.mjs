import { accountIconSvg, isAccountIcon } from '../shared/account-icons.mjs';
import { mountCameraPresence } from './camera-presence.mjs';
import { createCollaboration } from './collaboration-transport.mjs';
import { COLLABORATION_PROTOCOL_VERSION, REVIEW_NAME_MAX_LENGTH } from '../shared/collaboration-protocol.mjs';
import { clearWalkthroughFragment } from './walkthrough-link.mjs';

export function mountSharedReview({host,tools,peerHost,stage,revisionId,branch='main',getParams,navigate,furniture,navigation,roomsApi,presenceApi,accountName}) {
  const panel=document.createElement('details'), title=document.createElement('summary');
  panel.className='review-collaboration';
  title.textContent='Collaborate';panel.append(title);
  const name=document.createElement('input');name.placeholder='Your name';name.setAttribute('aria-label','Your name');name.maxLength=REVIEW_NAME_MAX_LENGTH;
  let defaultName = accountName?.value ?? '', defaultIcon = accountName?.icon ?? '';
  let followsAccountName = true;
  name.value = defaultName;
  name.addEventListener('input', () => { followsAccountName = name.value === defaultName; });
  function updateProfile() {
    defaultName = accountName.value;
    // An edit in Collaborate applies to this review.
    if (followsAccountName) name.value = defaultName;
    const icon = accountName.icon ?? '';
    const iconChanged = defaultIcon !== icon;
    defaultIcon = icon;
    if (reviewing) {
      if (iconChanged) connection?.setIcon(defaultIcon);
    } else {
      // Reauthenticate to pick up the saved profile for project presence.
      pausePresence();
      syncPresence();
    }
  }
  accountName?.addEventListener('change', updateProfile);
  const action=document.createElement('button'),steer=document.createElement('button'),link=document.createElement('input'),status=document.createElement('output');
  status.setAttribute('aria-live','polite');
  const invitation=new URLSearchParams(location.hash.slice(1));
  action.textContent=invitation.has('token')?'Join review':'Start review';
  steer.textContent='Take control';steer.hidden=true;
  link.readOnly=true;link.hidden=true;link.setAttribute('aria-label','Review invitation');
  const copy=document.createElement('button');copy.type='button';copy.textContent='Copy invite';copy.hidden=true;
  copy.onclick=async()=>{try{await navigator.clipboard.writeText(link.value);status.textContent='Invitation copied.';}catch{link.select();}};
  if (roomsApi) {
    panel.append(name,action,steer,link,copy,status);
    tools.append(panel);
  }
  if (roomsApi && invitation.has('token')) {
    panel.open = true;
    (name.value ? action : name).focus();
  }
  let connection, peers,credentials, applying=false, latest, lastView, lastSent=0,flow=0;
  const markers=new Map(),pointers=new Map();
  let pendingDraft;
  const presence = mountCameraPresence({viewport:host, peerHost:peerHost ?? tools, onFollow:id => connection?.followCamera(id)});
  // Project presence and invitation rooms are mutually exclusive. Only an
  // explicit review can share a pointer, steer the room or send a draft.
  let reviewing = false, pageActive = true;
  function pausePresence() {
    if (reviewing || !connection) return;
    connection.stop();
    connection = null;
    latest = null;
  }
  function syncPresence() {
    if (!presenceApi || reviewing || invitation.has('token')) return;
    if (!pageActive || document.hidden) return pausePresence();
    if (connection) return;
    const ws = new URL(presenceApi, location.href);
    if (ws.origin !== location.origin) return;
    ws.protocol = ws.protocol === 'https:' ? 'wss:' : 'ws:';
    ws.searchParams.set('revision', revisionId);
    ws.searchParams.set('branch', branch);
    connection = createCollaboration({
      presenceOnly:true, signalingUrl:ws.href, readCamera, onCamera,
      onState(next) {
        peers = next;
        presence.update({...next, peerId:next.peers.length ? next.peerId : null,
          disabledReason:'Viewing another version'});
      },
      onStatus(result) {
        if (result.code === 'camera-unavailable') presence.unavailable();
      },
    });
    connection.start();
  }
  function pageHide() { pageActive = false; pausePresence(); }
  function pageShow() { pageActive = true; syncPresence(); }

  // A personal follow shares only the camera and drawing context. Keep URL
  // parameters, furniture and revision history local to the viewer.
  function readCamera() {
    const params = getParams();
    return {revision:revisionId, scope:params.get('scope') || 'house', plan:params.get('view') === 'plan',
      pose:stage.readPose(), sheetView:navigation?.readSheetView()};
  }
  function onCamera(camera, from) {
    if (camera.revision !== revisionId || typeof camera.scope !== 'string' || typeof camera.plan !== 'boolean') return;
    const params = new URLSearchParams(getParams());
    params.set('scope', camera.scope);
    if (camera.plan) params.set('view','plan');
    else params.delete('view');
    receive({...camera, query:params.toString()}, from);
  }
  const snapshot=()=>({revision:revisionId,query:getParams().toString(),pose:stage.readPose(),sheetView:navigation?.readSheetView(),draft:furniture?.sharedDraft()});
  function publish() {
    connection?.publishCamera();
    if(!reviewing||applying||!connection||!peers?.peerId||peers.lease?.peerId!==peers.peerId)return;
    const view=snapshot();let encoded=JSON.stringify(view);
    if(encoded.length>15500 && view.draft){
      status.textContent='This layout is too large to share live. Camera and pointer sharing are available.';
      delete view.draft;encoded=JSON.stringify(view);
    }
    if(encoded===lastView || encoded.length>15500)return;
    if(connection.sendSnapshot(view))lastView=encoded;
  }
  async function receive(view, leader = null) {
    if (!view || view.revision !== revisionId || typeof view.query !== 'string') return;
    // A room-wide presentation can still update the shared layout while the
    // viewer has selected a different person's camera.
    if (!leader && view.draft && furniture) pendingDraft = view.draft;
    if (leader === peers.following) latest = {view, leader};
    if (applying) return;
    applying = true;
    try {
      while (latest || pendingDraft) {
        const next = latest, session = connection, draft = pendingDraft;
        latest = pendingDraft = null;
        if (next && next.leader === peers.following) {
          if (stage.isWalking) {
            stage.endReviewWalk();
            const url = clearWalkthroughFragment(new URL(location.href));
            if (url.href !== location.href) {
              try { history.replaceState(null, '', url); } catch { /* A sandbox may prohibit history changes. */ }
            }
          }
          if (next.view.query !== getParams().toString()) await navigate(new URLSearchParams(next.view.query));
        }
        if (session !== connection || !connection) return;
        if (draft && JSON.stringify(draft) !== JSON.stringify(furniture.sharedDraft())) await furniture.receiveDraft(draft);
        if (session !== connection) return;
        if (!next || next.leader !== peers.following) continue;
        if (next.view.sheetView) navigation?.applySheetView(next.view.sheetView);
        else stage.applyPose(next.view.pose);
        for (const [id, point] of pointers) cursor(point, id);
      }
    } catch(error) { status.textContent = error.message; }
    finally { applying = false; }
  }
  function cursor(sample,id){
    if(sample.visible)pointers.set(id,sample);else pointers.delete(id);
    let marker=markers.get(id);
    if(!sample.visible || sample.space!==getParams().get('scope')){marker?.remove();markers.delete(id);return;}
    if(!marker){marker=document.createElement('span');marker.className='review-pointer';marker.style.background=presence.color(id);host.append(marker);markers.set(id,marker);}
    const box=host.getBoundingClientRect(),sheet=navigation?.readSheetView();
    const point=sample.world && (sheet ? navigation.projectSheetWorld(sample.world) : stage.project(sample.world));
    if(sample.world && !point){marker.hidden=true;return;}
    const x=point?point.x-box.left:Number(sample.x)*box.width, y=point?point.y-box.top:Number(sample.y)*box.height;
    if(![x,y].every(Number.isFinite)){marker.hidden=true;return;}
    marker.hidden=false;marker.style.left=x+'px';marker.style.top=y+'px';
    const peer=peers?.peers.find(p=>p.id===id);
    const name=peer?.name??'Guest', icon=isAccountIcon(peer?.icon) ? peer.icon : undefined;
    if (marker.textContent!==name || marker.firstElementChild?.dataset.accountIcon!==icon) {
      marker.textContent=name;
      if(icon)marker.insertAdjacentHTML('afterbegin',accountIconSvg(icon,18));
    }
  }
  function pointer(e) {
    if(!reviewing||!connection)return;
    if(e.target.closest('.tk-presence, .view-controls, .tk-review-tools, .tk-review-nav, .stage-floor-navigation, .review-layout'))return leavePointer();
    if(performance.now()-lastSent<40)return;
    lastSent=performance.now();
    const r=host.getBoundingClientRect(),sheet=navigation?.readSheetView();
    const world=sheet?navigation.sheetRaycast(e.clientX,e.clientY):
      e.target.tagName==='CANVAS'?stage.raycast(e.clientX,e.clientY):null;
    if(!r.width || !r.height)return;
    connection.sendCursor({visible:true,space:getParams().get('scope'),world,
      x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))});
  }
  function leavePointer(){
    if(reviewing && lastSent)connection?.sendCursor({visible:false});
    lastSent=0;
  }
  function stop(){
    ++flow;const old=connection;connection=null;old?.stop();credentials=undefined;latest=pendingDraft=null;lastView=null;
    for(const marker of markers.values())marker.remove();markers.clear();pointers.clear();steer.hidden=link.hidden=copy.hidden=true;
    action.textContent=invitation.has('token')?'Join review':'Start review';status.textContent='';
    reviewing=false;
    lastSent=0;
    syncPresence();
  }
  action.onclick=async()=>{
    if(reviewing){stop();return;}
    const displayName = name.value.trim();
    if (!displayName) { name.focus(); return; }
    pausePresence();
    reviewing=true;
    let joining = invitation.has('token');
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
      connection=createCollaboration({...credentials,revision:revisionId,name:displayName,icon:defaultIcon,signalingUrl:ws.href,
        readCamera, onCamera, onSnapshot:view=>receive(view),onCursor:cursor,onState:next=>{
          presence.update({...next, name:displayName});
          peers=next;steer.disabled=!next.peerId || Boolean(next.lease&&next.lease.peerId!==next.peerId);
          steer.textContent=next.peerId&&next.lease?.peerId===next.peerId?'Release control':'Take control';
          const driver=next.lease?.peerId;
          const label=driver===next.peerId?'You are steering':next.peers.find(p=>p.id===driver)?.name;
          const guests=[...next.peers.filter(p=>p.id!==next.peerId).map(p=>p.name),displayName+' (you)'].join(', ');
          status.textContent=[guests,label && (driver===next.peerId?label:label+' is steering')].filter(Boolean).join(' · ');if(next.lease?.peerId===next.peerId)publish();
          for(const [id,marker] of markers)if(!next.peers.some(p=>p.id===id)){marker.remove();markers.delete(id);pointers.delete(id);}
        },onStatus:result=>{
          if (joining && result.status === 'connected') {
            joining = false;
            if (panel.contains(document.activeElement)) title.focus();
            panel.open = false;
            panel.dispatchEvent(new Event('turnkey:review-joined'));
          }
          if (result.code === 'camera-unavailable') presence.unavailable();
          if (result.fatal) stop();
          if (result.message) status.textContent = result.message;
        }});
      connection.start();steer.hidden=false;action.textContent='Leave review';
    }catch(error){if(flow===generation){stop();status.textContent=error.message;}}finally{action.disabled=false;}
  };
  steer.onclick=()=>{if(peers?.lease?.peerId===peers?.peerId)connection?.releaseControl();else {connection?.followCamera(null);connection?.requestControl();}};
  function takeBack(event) {
    if (!peers?.following || !event.target.closest('canvas, .tk-review-nav, .tk-review-sheets, .tk-review-tools, .stage-floor-navigation')) return;
    if (event.type === 'keydown' && !['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Enter',' '].includes(event.key)) return;
    connection.followCamera(null);
  }
  const gestures = ['pointerdown','wheel','keydown','change','click'];
  // Hosted reviews place the scope controls in a menu outside the stage.
  const targets = [host];
  if (navigation?.controls && !host.contains(navigation.controls)) targets.push(navigation.controls);
  for (const target of targets) for (const type of gestures) target.addEventListener(type, takeBack, {capture:true, passive:true});
  host.addEventListener('pointermove',pointer);host.addEventListener('pointerleave',leavePointer);
  function frame(){publish();for(const [id,point] of pointers)cursor(point,id);}
  host.addEventListener('turnkey:sheet-view',frame);
  const off=stage.onFrame(frame);
  if (presenceApi) {
    document.addEventListener('visibilitychange', syncPresence);
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    syncPresence();
  }
  return {
    publish,
    dispose() {
      pageActive = false;
      document.removeEventListener('visibilitychange', syncPresence);
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
      stop();
      off();
      for (const target of targets) for (const type of gestures) target.removeEventListener(type, takeBack, true);
      presence.dispose();
      accountName?.removeEventListener('change', updateProfile);
      host.removeEventListener('turnkey:sheet-view', frame);
      host.removeEventListener('pointermove', pointer);
      host.removeEventListener('pointerleave', leavePointer);
      panel.remove();
    },
  };
}
