import {comparisonBranchList,createProjectComparison} from './project-comparison.mjs';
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
        <p id="${id}-description">Move the camera in one version to change the angle in both.</p>
      </div>
      <p id="comparison-status" role="status"></p>
      <div id="comparison-cards"></div>
    </div>`;
  host.append(style,dialog);
  async function request(path){
    const response=await fetch(root+path);
    if([401,403].includes(response.status))throw Error('Sign in to compare project branches.');
    if(!response.ok)throw Object.assign(Error('The selected project version is unavailable.'),{status:response.status});
    return response.json();
  }
  const href=({revision,room})=>historicalReviewLocation(location.href,revision,room?'room/'+room:'house').href;
  const comparison=createProjectComparison({dialog,root,projectId,href,request});
  async function open(scope,trigger=document.activeElement,pair) {
    // A pinned embed only needs access to its two revisions.
    const {branches}=pair ? {branches:[]} : await comparisonBranchList(request);
    if(disposed || (trigger && !trigger.getClientRects().length) || (host.dataset.reviewScope && host.dataset.reviewScope!==scope))return;
    if(!pair && !branches.some(b=>b.headRevisionId!==revisionId))throw Error('There are no other project alternatives to compare.');
    const room=scope.startsWith('room/')?scope.slice(5):'';
    comparison.open({heads:branches,targetHead:revisionId,room,rooms:[{id:'',name:'Whole house'},...state.model.rooms],
      canEdit:false,limit:2,...pair,initialPose:pair?.initialPose ?? stage.readPose(),
      onClose:(pose,selectedRoom)=>{
        if(disposed)return;
        if(selectedRoom===room&&pose)stage.applyPose(pose);
        if(trigger?.isConnected)trigger.focus({preventScroll:true});
      }});
  }
  return {open,dispose(){disposed=true;comparison.dispose();dialog.remove();style.remove();}};
}
