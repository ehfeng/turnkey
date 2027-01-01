// Benchmark only. inspect() reads the trusted editor, never model arguments.
// A revision alone cannot establish current access or decision state.
import {isDeepStrictEqual as same} from 'node:util';
import {preloadRoomEdit,resumeRoomEdit} from 'turnkey/room-edit-session';

const id=x=>typeof x==='string'&&!!x.trim();
const usable=(c,s)=>c?.schemaVersion===1&&c.scope==='native'&&c.editPath==='typed'&&
  c.canEdit===true&&c.stale===false&&!c.incomplete&&!c.truncated&&!Object.keys(c.omitted??{}).length&&
  c.room?.id===s.roomId&&(!c.headRevisionId||c.headRevisionId===s.revisionId)&&
  ['projectId','branch','roomId','revisionId'].every(k=>s[k]===c[k]);

export function createWarmRoom(call,inspect){
  let cache;
  function current(){
    const {actor,projectId,branch,roomIds,revisionId,accessVersion,decisionVersion,canEdit,live}=inspect();
    if(!Array.isArray(roomIds)||roomIds.length!==1||canEdit!==true||
      ![actor,projectId,branch,revisionId,roomIds[0]].every(id)){
      cache=undefined;
      throw Error('Select one authorized editable room.');
    }
    const scope={projectId,branch,roomId:roomIds[0],revisionId};
    const trusted=live===true&&[accessVersion,decisionVersion].every(id);
    const key={actor,scope,trusted,accessVersion,decisionVersion};
    if(!trusted||!same(cache?.key,key))cache=undefined;
    return key;
  }
  function guard(key){
    if(!same(key,current()))throw Error('Room or access changed. Refresh before editing.');
  }
  function read(key){
    if(cache)return cache.promise;
    const promise=preloadRoomEdit(call,key.scope).then(({context})=>{
      if(!usable(context,key.scope))throw Error('Incomplete or outdated room.');
      return structuredClone(context);
    });
    if(key.trusted){
      cache={key,promise};
      promise.catch(()=>{if(cache?.promise===promise)cache=undefined;});
    }
    return promise;
  }
  async function warm(){
    const key=current();
    if(!key.trusted)return false;
    await read(key);
    guard(key);
    return true;
  }
  async function open(){
    const key=current(),context=await read(key);
    guard(key);
    const session=resumeRoomEdit(call,context);
    async function dispatch(method,input){
      const intent=structuredClone(input);
      guard(key);
      if(!key.trusted){
        const fresh=await read(key);
        guard(key);
        if(!same(context,fresh))throw Error('Room facts changed. Refresh before editing.');
      }
      let result;
      try{result=await session[method](intent);}
      catch(error){guard(key);throw error;}
      // Only this specific successful write may advance the observed head.
      // The original caller keeps the operation ID to reconcile late writes.
      const saved=method==='apply'&&result?.saved===true&&result.status==='pass'&&
        result.headRevisionId===result.revisionId&&result.revisionId!==key.scope.revisionId&&id(result.revisionId);
      const scope=saved?{...key.scope,revisionId:result.revisionId}:key.scope;
      const expected={...key,scope};
      guard(expected);
      if(result?.saved!==saved||result.baseRevisionId!==key.scope.revisionId||
        !['projectId','branch','roomId'].every(k=>result[k]===scope[k]))
        throw Error('Unexpected room result. Refresh before editing.');
      if(!usable(result.context,scope)){
        const {context:discard,...receipt}=result;
        return receipt;
      }
      if(saved&&key.trusted)
        cache={key:expected,promise:Promise.resolve(structuredClone(result.context))};
      return result;
    }
    return {context:structuredClone(context),apply:x=>dispatch('apply',x),evaluate:x=>dispatch('evaluate',x)};
  }
  return {warm,open};
}
