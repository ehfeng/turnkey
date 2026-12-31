// Verify the held-out answer key against the SQLite service without using the compiler.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {preloadRoomEdit} from 'turnkey/room-edit-session';
import {nodeDesignStorage} from '../../../server/design-plugin.mjs';
import {createProjectService} from '../../../server/project-api.mjs';
import {createProjectStore} from '../../../server/project-store.mjs';
import {branch,roomId} from './complex-fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {holdouts,expectedHoldouts} from './spec-holdout.mjs';

for(const [name,{outcome,poses,gaps}] of Object.entries(holdouts)){
  if(outcome==='clarify')continue;
  test('held-out '+name+' measures both gaps and preserves atomicity',async t=>{
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const actor={id:'owner'},projectId='held-out';
    const store=createProjectStore({projectId,...nodeDesignStorage(db)});
    const state={...hostedFixture(),viewer:{},boards:{}};
    const {revisionId}=store.initializeProject({actor,branch,state,operationId:'seed'});
    const head=()=>store.listBranches().find(b=>b.name===branch).headRevisionId;
    const service=createProjectService({store,authorize:()=>({actor})});
    const call=(tool,args)=>service.execute(tool,args,new Request('https://rooms.example/mcp'));
    const room=await preloadRoomEdit(call,{projectId,branch,roomId});
    const proposal=expectedHoldouts[name],save=outcome==='saved';
    const preview=await room.evaluate(proposal);
    assert.equal(preview.saved,false);
    assert.equal(head(),revisionId);
    const receipt=await room.apply({...proposal,operationId:name});
    for(const result of [preview,receipt]){
      assert.equal(result.status,save?'pass':'blocked');
      assert.deepEqual(result.edits,Object.entries(poses).map(([id,pose])=>({type:'move_furniture',id,pose})));
      assert.deepEqual(result.clearances.map(({instanceIds,minimumMm,distanceMm})=>
        [...instanceIds,minimumMm,distanceMm]),gaps);
      assert.deepEqual(result.clearances.map(g=>g.met),save?[true,true]:[true,false]);
    }
    assert.equal(receipt.saved,save);
    assert.equal(head()===revisionId,!save);
    if(save)assert.equal(head(),receipt.revisionId);
    const expected=state.design.instances.map(item=>save?{...item,...poses[item.id]}:item);
    assert.deepEqual(store.getRevision(head()).state.design.instances,expected);
  });
}
