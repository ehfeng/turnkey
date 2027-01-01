// Host adapter for single-room, native furniture edits. Only turn.packet
// belongs in the model prompt. Keep the rest inside the authenticated client.
import {sameJson as same} from '../shared/project.mjs';
import {preloadRoomEdit,resumeRoomEdit} from './room-edit-session.mjs';
import {projectRoomContext,isCompleteRoomContext} from './room-agent-context.mjs';
import {decodeRoomCommand,roomAgentInstructions} from './room-agent-command.mjs';
import {roomEditConfirmation} from './room-agent-receipt.mjs';

export {projectRoomContext,roomEditConfirmation};

const id=v=>typeof v==='string'&&!!v.trim()&&v.length<=1024&&!/[\u0000-\u001f\u007f]/.test(v);
const matches=(r,key)=>r?.projectId===key.projectId&&r.branch===key.branch&&r.roomId===key.roomId;
const usable=(c,key)=>isCompleteRoomContext(c,false)&&matches(c,key)&&c.revisionId===key.revisionId&&c.canEdit===key.canEdit;

export function createRoomAgent(call,inspect){
  if(typeof call!=='function'||typeof inspect!=='function')throw new TypeError('Supply the authenticated tool caller and a current editor snapshot reader.');
  let cached,prior,observed,epoch=0;
  function clear(){cached=prior=observed=undefined;epoch++;}

  // Never trust a revision as a proxy for live permissions or decisions.
  // A host without both live version signals re-reads at point of use.
  function current(){
    const {actor,projectId,branch,roomId,revisionId,canEdit,instanceId=null,live=false,
      accessVersion=null,decisionVersion=null}=inspect()??{};
    if(![actor,projectId,branch,roomId,revisionId].every(id)||typeof canEdit!=='boolean'||
      (instanceId!==null&&!id(instanceId))||[accessVersion,decisionVersion].some(v=>v!==null&&!id(v))){
      clear();
      throw new Error('Select a single authorized room and revision.');
    }
    const trusted=live===true&&id(accessVersion)&&id(decisionVersion);
    // Returning to a selection must never revive a proposal from a previous
    // visit. The head is checked separately to allow our own confirmed save.
    const scope={actor,projectId,branch,roomId,canEdit,instanceId,trusted,accessVersion,decisionVersion};
    if(observed&&!same(observed,scope))clear();
    observed=scope;
    const key={epoch,...scope,revisionId};
    if(!trusted||!same(cached?.key,key))cached=undefined;
    if(!trusted||!same(prior?.key,key))prior=undefined;
    return key;
  }
  function guard(key){
    if(!same(current(),key))throw new Error('Room, identity or access changed. Refresh before continuing.');
  }
  async function read(key){
    const {projectId,branch,roomId,revisionId}=key;
    const {context}=await preloadRoomEdit(call,{projectId,branch,roomId,revisionId});
    guard(key);
    if(!usable(context,key))throw new Error('Expected a complete current native room. Use the full inspection workflow.');
    if(key.instanceId&&!context.furniture.some(f=>f.id===key.instanceId))
      throw new Error('Selected furniture is outside this room.');
    return structuredClone(context);
  }
  function load(key){
    if(!key.trusted)return read(key);
    if(cached)return cached.promise;
    const promise=read(key);
    cached={key,promise};
    promise.catch(()=>{if(cached?.promise===promise)cached=undefined;});
    return promise;
  }
  async function preload(){
    const key=current();
    if(!key.trusted)return false;
    await load(key);
    guard(key);
    return true;
  }

  async function prepare({mode='preview',operationId,requiredGaps,previous}={}){
    const key=current(),save=mode==='save';
    if(!['preview','save'].includes(mode)||(save?(!key.canEdit||!id(operationId)):operationId!==undefined))
      throw new Error('Use preview or an authorized save with a stable operation ID.');
    const guards=structuredClone(requiredGaps);
    const context=await load(key);
    guard(key);
    const session=resumeRoomEdit(call,context);
    // Supplying the exact previous turn asserts the host retained its prompt
    // and command in this conversation. No cross-session or optimistic deltas.
    let packet;
    if(prior&&previous===prior.turn&&same(prior.context,context)&&same(previous.packet,prior.packet)){
      packet={mode,roomId:key.roomId,previousOutcome:prior.outcome,updatedPoses:prior.poses,
        instructions:'Same room and JSON rules. Apply these absolute pose updates to the last persisted layout. All other facts are unchanged.'};
    }else{
      const projection=projectRoomContext(context);
      if(key.instanceId)projection.selection={instanceId:key.instanceId};
      packet={mode,context:projection,instructions:roomAgentInstructions};
      if(context.furniture.some(f=>f.bounds||f.offsetMm||f.wallMount))
        packet.instructions+=' Toward and away use the current instance origins in action order. If the requested center differs from the origin, ask for clarification.';
    }
    const issued=structuredClone(packet);
    prior=undefined;
    let used=false;
    async function submit(command){
      if(used)throw new Error('This room turn has already been submitted.');
      guard(key);
      const input=decodeRoomCommand(command,context);
      if(input.question){used=true;return input;}
      if(guards!==undefined&&!same(input.clearances,guards))
        throw new Error('Proposal does not match the requested gap checks.');
      // MCP accepts an omitted list or at least one requested gap.
      if(!input.clearances.length)delete input.clearances;
      used=true;
      if(!key.trusted){
        const fresh=await read(key);
        guard(key);
        if(!same(fresh,context))throw new Error('Room facts changed. Refresh before continuing.');
      }
      if(save)input.operationId=operationId;
      let result;
      try{
        result=await (save?session.apply(structuredClone(input)):session.evaluate(structuredClone(input)));
      }catch(error){
        cached=prior=undefined;
        guard(key);
        throw error;
      }
      // A caller may observe the new head before the response, or update
      // its local head after delivery. Never display a late reply to a new
      // principal. The original caller retains the operation ID for recovery.
      cached=prior=undefined;
      const after=current();
      const changed=save&&result?.saved===true&&result.status==='pass'&&id(result.revisionId)&&
        result.revisionId===result.headRevisionId&&result.revisionId!==key.revisionId;
      const next=changed?{...key,revisionId:result.revisionId}:key;
      if(!same(after,key)&&!same(after,next))throw new Error('Room changed during dispatch. Reconcile the original operation before continuing.');
      if(!matches(result,key)||result.baseRevisionId!==key.revisionId||result.saved!==changed)
        throw new Error('Unexpected result for this room. Check the original operation.');
      const fresh=usable(result.context,next);
      const confirmation=fresh?roomEditConfirmation({context,input,result,save}):null;
      if(confirmation&&key.trusted){
        const persisted=structuredClone(result.context);
        cached={key:next,promise:Promise.resolve(persisted)};
        prior={turn,key:next,context:persisted,packet:issued,outcome:result.displayMode,
          poses:changed?result.edits.map(e=>({id:e.id,...e.pose})):[]};
      }
      // Superseded saves still carry important evidence for the card. A
      // matching stale packet can be displayed but is never reusable.
      const historical=result.context?.stale===true&&matches(result.context,next)&&
        result.context.room?.id===next.roomId&&result.context.revisionId===next.revisionId;
      if(result.context&&!fresh&&!historical){
        // Withhold mismatched nested data, but retain the operation outcome.
        const {context:discard,...receipt}=result;
        return {result:{...receipt,contextUnavailable:true},confirmation:null};
      }
      return {result,confirmation};
    }
    const turn={packet,submit};
    return turn;
  }
  return {preload,prepare,clear};
}
