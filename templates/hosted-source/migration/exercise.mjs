// Exercise an imported capture on a private working copy, preserving every accepted head.
export async function exerciseSource(env,stub,manifest) {
  const {branch,roomId,partId}=JSON.parse(env.MIGRATION_EXERCISE);
  const revisionId=manifest.heads[branch],prefix='migration-check-'+revisionId+'-'+env.SOURCE_RUNTIME_SHA256;
  const origin='https://staged-project.invalid',base=origin+'/api/projects/'+encodeURIComponent(manifest.project);
  const headers={'Authorization':'Bearer '+env.MIGRATION_MEMBERSHIP,'Content-Type':'application/json','Accept':'application/json, text/event-stream'};
  const tool=async(name,args,allowError=false)=>{
    const req=new Request(base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name,arguments:{projectId:manifest.project,...args}}})});
    const response=await stub.fetch(req),msg=await response.json();
    const value=msg.result?.structuredContent;
    if(!allowError && (!response.ok || msg.error || msg.result?.isError))throw Error(name+' failed: '+JSON.stringify(value?.error??msg.error).slice(0,1100));
    return value;
  };
  const revision=await tool('get_project_revision',{revisionId}),state=revision.state;
  const binding=state.importProvenance?.sourceBindings,part=binding?.parts.find(v=>v.kind==='mesh'&&v.id===partId);
  if(!part || !state.design.instances.length)throw Error('Select a bound room part and a revision with movable furniture.');
  const draft=await tool('open_working_copy',{branch,fromRevisionId:revisionId,operationId:prefix+'-open'});
  const {workingCopyId,draftVersion}=draft;
  const moved=await tool('edit_working_model',{workingCopyId,expectedDraftVersion:draftVersion,operationId:prefix+'-outside',
    edits:[{type:'move_furniture',id:state.design.instances[0].id,pose:{xMm:1e8,yMm:1e8}}]},true);
  let rejected=moved?.error;
  if(!rejected && moved?.draftVersion) {
    const review=await tool('review_working_copy',{workingCopyId,draftVersion:moved.draftVersion},true);
    rejected=review?.error;
  }
  if(!rejected || !/placement_bounds|outside the room|outside the measured room|out of bounds/i.test(JSON.stringify(rejected)))throw Error('Out-of-bounds furniture failed to produce a physical diagnostic: '+JSON.stringify(rejected).slice(0,400));
  const valid=await tool('open_working_copy',{branch,fromRevisionId:revisionId,operationId:prefix+'-valid-open'});
  const text='  const material=document.materials.find(row=>Number.isInteger(row.color));\n  if(!material) throw Error("No editable material");\n  material.color=material.color===0x65856c?0x71865a:0x65856c;\n  return document;';
  const edited=await tool('edit_working_files',{workingCopyId:valid.workingCopyId,expectedDraftVersion:valid.draftVersion,operationId:prefix+'-color',
    edits:[{op:'replace',path:part.path,oldText:'  return document;',newText:text}]});
  const review=await tool('review_working_copy',{workingCopyId:valid.workingCopyId,draftVersion:edited.draftVersion});
  if(review.diagnostics?.length || review.roomIds?.length!==1 || review.roomIds[0]!==roomId || !review.viewerUrl)
    throw Error('Ordinary room material edit must affect just '+roomId+'. Reported rooms: '+JSON.stringify(review.roomIds));
  const result={rejectedOutOfBounds:true,reviewedSourceEdit:true,roomIds:review.roomIds,reportId:review.reportId};
  const pending=binding.pendingPlacements?.[0];
  if(pending) {
    const target=binding.parts.find(p=>p.kind==='mesh'&&p.id===pending.meshId);
    const other=await tool('open_working_copy',{branch,fromRevisionId:revisionId,operationId:prefix+'-pending-open'});
    const newText='  function move(node) {\n    if(node.userData?.itemId==='+JSON.stringify(pending.itemId)+') {\n      node.matrix??=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];\n      node.matrix[12]+=0.1;\n    }\n    node.children?.forEach(move);\n  }\n  move(document.object);\n  return document;';
    const changed=await tool('edit_working_files',{workingCopyId:other.workingCopyId,expectedDraftVersion:0,operationId:prefix+'-pending-edit',
      edits:[{op:'replace',path:target.path,oldText:'  return document;',newText}]});
    const preview=await tool('review_working_copy',{workingCopyId:other.workingCopyId,draftVersion:changed.draftVersion},true);
    if(!preview?.error||!/declare measured floor or wall support/i.test(JSON.stringify(preview.error)))throw Error('Unmeasured fixture edit did not produce a support diagnostic: '+JSON.stringify(preview.error).slice(0,500));
    result.rejectedUnsupportedProceduralMove=true;
  }
  const branches=await tool('list_branches',{});
  if(branches.branches.find(v=>v.name===branch)?.headRevisionId!==revisionId)throw Error('A draft unexpectedly published to the accepted branch.');
  return {...result,preservedHead:revisionId};
}
