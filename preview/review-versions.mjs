import {createProjectComparison} from './project-comparison.mjs';

export function createReviewVersions({host,projectId,state,stage,revisionId}) {
  const root='/api/projects/'+encodeURIComponent(projectId);
  let disposed=false;
  const dialog=document.createElement('dialog');
  dialog.className='tk-review-versions';
  dialog.innerHTML='<header><h2>Compare project versions</h2><button type="button" id="close-comparison">Close</button></header><label>View <select id="compare-room"></select></label><p id="comparison-status" role="status"></p><section id="comparison-cards"></section>';
  host.append(dialog);
  async function request(path){
    const response=await fetch(root+path);
    if([401,403].includes(response.status))throw Error('Sign in through Browse versions to compare project branches.');
    if(!response.ok)throw Error('The selected project version is unavailable.');
    return response.json();
  }
  const href=({revision,branch,room})=>{
    const url=new URL('/',location.href);
    if(revision)url.searchParams.set('revision',revision);
    if(branch)url.searchParams.set('branch',branch);
    if(room)url.searchParams.set('scope','room/'+room);
    return url.href;
  };
  const comparison=createProjectComparison({dialog,root,href,request});
  async function open(scope) {
    const {branches}=await request('/branches');
    if(disposed)return;
    const other=branches.filter(b=>b.completeness!=='source-only'&&b.headRevisionId!==revisionId);
    if(!other.length)throw Error('There are no other complete project alternatives to compare.');
    let current='Current view · '+revisionId.slice(0,8);
    while(other.some(b=>b.name===current))current+=' (selected)';
    const head={name:current,headRevisionId:revisionId,completeness:'complete'};
    const room=scope.startsWith('room/')?scope.slice(5):'';
    comparison.open({heads:[head,...other],target:current,room,rooms:[{id:'',name:'Whole house'},...state.model.rooms],
      canEdit:false,initialChoices:[current,other[0].name],initialPose:stage.readPose(),
      onClose:(pose,selectedRoom)=>{if(!disposed&&selectedRoom===room&&pose)stage.applyPose(pose);}});
  }
  return {open,dispose(){disposed=true;comparison.dispose();dialog.remove();}};
}
