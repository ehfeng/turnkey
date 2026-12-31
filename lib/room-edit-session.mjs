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

const validId=value=>typeof value==='string' && value.trim() && value.length<=1024 && !/[\u0000-\u001f\u007f]/.test(value);
const current=packet=>packet?.scope==='native' && packet.editPath==='typed' && packet.stale===false &&
  !packet.truncated && !packet.incomplete && (!packet.headRevisionId || packet.headRevisionId===packet.revisionId);

// Rendering is a best-effort notification. The UI cannot mutate the receipt,
// delay a confirmed request, or turn an acknowledged write into a failed call.
function notify(show,result) {
  try { Promise.resolve(show(structuredClone(result))).catch(()=>{}); } catch {}
}

export function resumeRoomEdit(call, context) {
  const {projectId,branch,roomId,revisionId:baseRevisionId,canEdit}=context;
  if (![projectId,branch,roomId,baseRevisionId].every(validId))
    throw new Error('A project, branch, room and revision are required.');
  const eligible=current(context);
  function request(save,{actions,clearances,operationId}) {
    if (!eligible) throw new Error('Use current, complete native context for room actions.');
    if (save && (canEdit!==true || !validId(operationId))) throw new Error('Saving requires write access and an operationId.');
    return {projectId,branch,roomId,baseRevisionId,actions,...(clearances!==undefined&&{clearances}),...(save&&{operationId})};
  }
  const matches=row=>row?.projectId===projectId && row.branch===branch && row.roomId===roomId;
  function checkResult(result,write) {
    const {saved,status,displayMode,revisionId,headRevisionId,context:packet}=result??{};
    const mode=saved ? 'saved' : !write && status==='pass' ? 'preview' : 'unchanged';
    if (!matches(result) || result.baseRevisionId!==baseRevisionId || typeof saved!=='boolean' ||
        !['pass','blocked','warning','incomplete'].includes(status) || displayMode!==mode ||
        (saved && (!write || status!=='pass' || !validId(revisionId) || revisionId===baseRevisionId || revisionId!==headRevisionId)) ||
        (packet && (!matches(packet) || packet.revisionId!==(saved?revisionId:baseRevisionId))))
      throw new Error('Unexpected room edit result for this session.');
  }
  async function applyWithPreview(input,show) {
    if (typeof show!=='function') throw new TypeError('Supply a room result callback.');
    // Snapshot the intent before the first await. Only the write carries its
    // retry ID. If its outcome is uncertain, retry apply with the original input.
    const intent=structuredClone(request(true,input));
    const preview=await call('evaluate_room_edit',structuredClone(request(false,intent)));
    checkResult(preview,false);
    if (preview.status==='pass' && (preview.truncated || !current(preview.context) || preview.context.canEdit!==true))
      throw new Error('Refresh room context and access before saving.');
    notify(show,preview);
    if (preview.status!=='pass') return preview;
    const result=await call('apply_room_edit',intent);
    checkResult(result,true);
    notify(show,result);
    return result;
  }
  return {context,evaluate:input=>call('evaluate_room_edit',request(false,input)),
    apply:input=>call('apply_room_edit',request(true,input)),applyWithPreview};
}
