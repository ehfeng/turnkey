// Local study only. This path requires an explicit request with exactly two
// minimums and a client capable of presenting the receipt itself.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {intro} from './input-variants.mjs';
import {parseCommand} from './save-commands.mjs';
import {inputCases,expectedInputs} from './input-cases.mjs';
import {holdouts,expectedHoldouts} from './spec-holdout.mjs';

export const requests={...inputCases,blocked:holdouts.blocked};
const expected={...expectedInputs,blocked:expectedHoldouts.blocked};
const rules='Return only one JSON object {"do":[...],"gaps":[{"a":"ID","b":"ID","min":100},...]}. '+
  'Move toward with {"move":"ID","to":"TARGET","mm":100} or rotate with {"turn":"ID","deg":90}. '+
  'Use furniture IDs, whole mm and signed degrees. Keep all actions and both minimums in order. '+
  'The host binds the room and revision, conditionally saves and reports both gaps.';

export async function trial(scenario){
  assert.ok(Object.hasOwn(requests,scenario),'Unsupported request');
  const room=await roomEditContext({
    projectId:'synthetic',listBranches:()=>[{name:'trial',headRevisionId:'seed'}],
    getRevision:()=>({state:hostedFixture()}),relatedDecisions:()=>[],
  },{branch:'trial',roomId:'sunroom'},{writer:true,names:new Set(['apply_project_edits'])});
  const packet=intro(room,requests[scenario].request,'compact','json');
  packet.instructions=rules;
  return {packet,parse(raw){
    const input=parseCommand(raw,'compact',room);
    assert.deepEqual(input,expected[scenario],'The submitted command does not match the independent key');
    return input;
  }};
}

if(fileURLToPath(import.meta.url)===process.argv[1]){
  console.log(JSON.stringify((await trial(process.argv[2])).packet));
}
