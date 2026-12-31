// call(name, arguments) returns the parsed tool result and throws on MCP errors.
// A session belongs to one authenticated client and a single observed version.
// Keep the scope outside of model-generated arguments, including on retries.
export async function preloadRoomEdit(call, scope) {
  const expected={...scope};
  const context=await call('get_room_edit_context',scope);
  for (const [key,value] of Object.entries(expected)) {
    if (value!==undefined && context[key]!==value) throw new Error('Room context does not match '+key+'.');
  }
  return resumeRoomEdit(call,context);
}

export function resumeRoomEdit(call, context) {
  const {projectId,branch,roomId,revisionId:baseRevisionId,editPath,scope,canEdit,stale,truncated,incomplete}=context;
  if (![projectId,branch,roomId,baseRevisionId].every(value=>typeof value==='string'&&value))
    throw new Error('A project, branch, room and revision are required.');
  function run(save,{actions,clearances,operationId}) {
    if (scope!=='native'||editPath!=='typed'||stale!==false||truncated||incomplete)
      throw new Error('Use current, complete native context for room actions.');
    if (save && (!canEdit || !operationId)) throw new Error('Saving requires write access and an operationId.');
    return call(save?'apply_room_edit':'evaluate_room_edit',{
      projectId,branch,roomId,baseRevisionId,actions,...(clearances!==undefined&&{clearances}),...(save&&{operationId}),
    });
  }
  return {context,evaluate:input=>run(false,input),apply:input=>run(true,input)};
}
