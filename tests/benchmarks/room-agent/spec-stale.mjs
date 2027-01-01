// Read-only stale-snapshot drill. Reuse a successful trial's *initial*
// setup after its hosted branch advanced. Only the check relay is needed.
import assert from 'node:assert/strict';
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {createFrameMeter} from './hosted-frames.mjs';
import {roomId} from './complex-fixture.mjs';
import {specCases} from './spec-cases.mjs';
import {runProposal} from './spec-session.mjs';

const [root,previous]=process.argv.slice(2);
const read=async path=>JSON.parse(await readFile(path,'utf8'));
const {revision,branches,decisions,plan}=await read(join(root,'setup.json'));
const {branch,scenario}=plan.find(t=>t.id===previous);
assert.notEqual(branch,'main');
const prior=await read(join(root,previous,'receipt'));
assert.ok(prior.saved&&prior.branch===branch&&prior.revisionId!==revision.id);
const context=await roomEditContext({projectId:revision.projectId,listBranches:()=>branches,
  getRevision:()=>revision,relatedDecisions:()=>decisions},{branch,roomId},
  {writer:true,names:new Set(['apply_project_edits'])});
const dir=join(root,'stale');
await mkdir(dir,{mode:0o700});
const meter=await createFrameMeter({dir});
try{
  await meter.prepare(context);
  const start=Date.now();
  let rejectedAt;
  const evaluate=async args=>{
    await writeFile(join(dir,'request.tmp'),JSON.stringify(args),{mode:0o600,flag:'wx'});
    await rename(join(dir,'request.tmp'),join(dir,'check.request'));
    while(Date.now()-start<90000){
      try{
        const response=await read(join(dir,'check.response'));
        assert.equal(response.stale,true);
        rejectedAt=response.at;
        throw Error('Hosted branch advanced');
      }catch(error){
        if(error.code!=='ENOENT')throw error;
      }
      await pause(4);
    }
    throw Error('No hosted response');
  };
  // The cached room looks current to this client until the remote check.
  // No write callback is supplied, even on an unexpected success.
  await assert.rejects(runProposal({revision,context,request:specCases[scenario].request,agent:null,
    evaluate,display:meter,isCurrent:()=>true}),/Hosted branch advanced/);
  const {proposedAt,restoredAt}=await meter.report();
  assert.ok(proposedAt<rejectedAt&&rejectedAt<=restoredAt);
  const row={scenario,proposedMs:Math.round(proposedAt-start),rejectedMs:rejectedAt-start,
    restoredMs:Math.round(restoredAt-start),saved:false};
  await writeFile(join(dir,'report'),JSON.stringify(row));
  console.log(JSON.stringify(row));
}finally{await meter.close()}
