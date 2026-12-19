import {createProjectComparison} from './project-comparison.mjs';
import {historicalReviewLocation} from './review-location.mjs';
import {reviewVersionsStyle} from './review-versions-style.mjs';

let dialogSequence = 0;

export function createReviewVersions({host,projectId,state,stage,revisionId}) {
  const root='/api/projects/'+encodeURIComponent(projectId);
  let disposed=false;
  const id=`tk-review-versions-${++dialogSequence}`;
  const style=document.createElement('style');
  style.textContent=reviewVersionsStyle;
  const dialog=document.createElement('dialog');
  dialog.className='tk-review-versions';
  dialog.setAttribute('aria-labelledby',id+'-title');
  dialog.setAttribute('aria-describedby',id+'-description');
  dialog.innerHTML=`
    <header class="tk-review-versions-header">
      <h2 id="${id}-title">Compare project versions</h2>
      <button type="button" id="close-comparison" autofocus>Close</button>
    </header>
    <div class="tk-review-versions-content">
      <div class="tk-review-versions-controls">
        <label>View <select id="compare-room"></select></label>
        <p id="${id}-description">Move either 3D view to see both versions from the same angle.</p>
      </div>
      <p id="comparison-status" role="status"></p>
      <div id="comparison-cards"></div>
    </div>`;
  host.append(style,dialog);
  async function request(path){
    const response=await fetch(root+path);
    if([401,403].includes(response.status))throw Error('Sign in to compare project branches.');
    if(!response.ok)throw Error('The selected project version is unavailable.');
    return response.json();
  }
  const href=({revision,room})=>historicalReviewLocation(location.href,revision,room?'room/'+room:'house').href;
  const comparison=createProjectComparison({dialog,root,href,request});
  async function open(scope,trigger=document.activeElement) {
    const {branches}=await request('/branches');
    if(disposed || !trigger?.getClientRects().length || (host.dataset.reviewScope && host.dataset.reviewScope!==scope))return;
    const other=branches.filter(b=>b.completeness!=='source-only'&&b.headRevisionId!==revisionId);
    if(!other.length)throw Error('There are no other complete project alternatives to compare.');
    let current='Current view · '+revisionId.slice(0,8);
    while(other.some(b=>b.name===current))current+=' (selected)';
    const head={name:current,headRevisionId:revisionId,completeness:'complete'};
    const room=scope.startsWith('room/')?scope.slice(5):'';
    comparison.open({heads:[head,...other],target:current,room,rooms:[{id:'',name:'Whole house'},...state.model.rooms],
      canEdit:false,initialChoices:[current,other[0].name],initialPose:stage.readPose(),
      onClose:(pose,selectedRoom)=>{
        if(disposed)return;
        if(selectedRoom===room&&pose)stage.applyPose(pose);
        if(trigger?.isConnected)trigger.focus({preventScroll:true});
      }});
  }
  return {open,dispose(){disposed=true;comparison.dispose();dialog.remove();style.remove();}};
}
