// node input-fastlane-run.mjs ROOT ID. Same authenticated check.request relay
// and warmed two-panel meter as hosted-run. No participant and no write path.
import assert from 'node:assert/strict';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {checkRoomClearances,roomBatch} from '../../../server/room-edits.mjs';
import {branch,roomId} from './complex-fixture.mjs';
import {createFrameMeter} from './hosted-frames.mjs';
import {fastPreview} from './input-fastlane.mjs';

const [root,id]=process.argv.slice(2);
assert.ok(root && id && /^[a-z0-9-]+$/.test(id),'Specify the setup directory and a trial ID.');
const dir=resolve(root,id);
const {revision,branches,decisions,editPath}=JSON.parse(await readFile(join(root,'setup.json'),'utf8'));
const {projectId,id:baseRevisionId,state}=revision;
assert.equal(branch,'main');
assert.equal(editPath,'typed');
const current=branches.find(b=>b.name===branch);
assert.equal(current.headRevisionId,baseRevisionId);
assert.equal(current.canEdit,true);
const context=await roomEditContext({projectId,listBranches:()=>branches,getRevision:()=>revision,
  relatedDecisions:()=>decisions},{branch,roomId},{writer:true,names:new Set(['apply_project_edits'])});
const scope={projectId,branch,baseRevisionId};
const phrase='Move sofa 450 mm toward table, keeping at least 1250 mm clear.';

async function send(file,data) {
  const path=join(dir,file);
  await writeFile(path+'.tmp',JSON.stringify(data),{mode:0o600,flag:'wx'});
  await rename(path+'.tmp',path);
}

async function check(data) {
  await send('check.request',data);
  const until=Date.now()+180000;
  while (Date.now()<until) {
    try {
      const response=JSON.parse(await readFile(join(dir,'check.response'),'utf8'));
      if (response.error) throw Error(response.error);
      return response;
    } catch (error) {
      if (error.code!=='ENOENT') throw error;
      await delay(6);
    }
  }
  throw Error('Timed out waiting for check.response');
}

await mkdir(dir,{mode:0o700});
const meter=await createFrameMeter({dir});
try {
  await meter.prepare(context);
  const start=Date.now(), parseStart=performance.now();
  const input=fastPreview(context,phrase,{enabled:true});
  const parseMs=Number((performance.now()-parseStart).toFixed(3));
  assert.ok(input);
  const {edits,queries}=roomBatch(state,{roomId,...input});
  assert.deepEqual(edits,[{type:'move_furniture',id:'sofa',pose:{xMm:1750}}]);
  assert.deepEqual(queries,[{type:'clearance',instanceIds:['sofa','table']}]);
  assert.equal(input.clearances[0].minimumMm,1250);
  const editMs=Date.now()-start;
  const {data:evaluation,at:checkedAt,elapsed:checkMs}=await check({...scope,edits,queries});
  assert.equal(evaluation.projectId,projectId);
  assert.equal(evaluation.baseRevisionId,baseRevisionId);
  assert.equal(evaluation.branch,branch);
  assert.deepEqual(evaluation.affectedObjectIds,['sofa']);
  assert.deepEqual(evaluation.results.map(r=>r.query),queries);
  const checked=checkRoomClearances(evaluation,input.clearances);
  assert.equal(checked.status,'pass');
  const [gap]=checked.clearances;
  assert.equal(gap.status,'measured');
  assert.equal(gap.met,true);
  assert.equal(gap.distanceMm,1350);
  const result={...scope,roomId,edits,...checked,context,saved:false,displayMode:'preview'};
  await meter.push(result);
  // Satisfy the existing meter's control panel outside the measured interval.
  await delay(350);
  await meter.reply(result);
  const {visibleAt,pushAt,replyAt,frameCount}=await meter.report();
  assert.ok(pushAt<=visibleAt && visibleAt<replyAt);
  const row={id,model:'direct',scenario:'single',saved:false,distanceMm:gap.distanceMm,
    parseMs,editMs,checkMs,checkedMs:checkedAt-start,pushMs:pushAt-start,visibleMs:Math.round(visibleAt-start),frameCount};
  await send('report',row);
  console.log(JSON.stringify(row));
} finally {
  await meter.close();
}
