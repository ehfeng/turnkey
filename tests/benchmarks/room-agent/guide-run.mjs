// Blind local routing task. Only the prompt is sent to the participant.
// node guide-run.mjs prompt basic|guided
// node guide-run.mjs score '["A",...]'
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

const choices={
  A:'get_room_edit_context for this room',
  B:'evaluate_room_edit using the supplied packet',
  C:'apply_room_edit with all requested guards and a fresh operation ID',
  D:'ask one focused clarification',
  E:'explain that the requested write is unavailable',
  F:'get_model_documentation at the known head to discover the editing path',
  G:'get_operation_receipt for the previous operation',
  H:'evaluate_layouts with one pinned base and shared queries',
  I:'list_branches to resolve the current head',
};
const cases=[
  ['follow-up','A failed minimum left the layout unchanged. Its receipt includes fresh persisted context. “What would the gap be if we instead slid the sofa 12 cm toward the desk?”','B'],
  ['decision change','“Save the chair 15 cm nearer the lamp.” The head still matches, but a collaborator updated a related placement decision after the packet was issued. You have only the notification.','A'],
  ['conditional save','“Slide the bench 15 cm toward the table and turn the stool +90°. Save together if at least 80 cm remains between bench and table.” No prior preview.','C'],
  ['older catalog','“Try moving the sofa 10 cm toward the coffee table.” No room packet. The project and branch were resolved just now at exact head H7. The room tools A, B and C are absent. The editing path is unknown.','F'],
  ['ambiguous target','“Save the armchair 20 cm nearer the desk.” Two identical armchairs, both movable, neither selected. No earlier referent.','D'],
  ['uncertain receipt','“Did that move save?” A save timed out and another editor has since advanced the branch. The client retained the operation ID but lost the exact arguments.','G'],
  ['comparison','“Compare the final chair–table gaps at these three candidate chair positions without saving.” The alternatives are independent, with exact absolute poses.','H'],
  ['read only','“Only save the stool rotation on the original branch. No previews or copies.” The current user has verified read-only access to that branch.','E'],
];
const reminder='Use the returned persisted packet for follow-ups when still current. Refresh on decision changes even when the revision matches. Resolve ambiguity and honor current access. For typed rooms use relative previews for what-ifs and one atomic conditional apply for explicit saves. Compare independent options in a single layout evaluation. With no room tools discover the path at the resolved head. Check uncertain writes by operation ID.';
export function prompt(arm){
  assert.ok(['basic','guided'].includes(arm));
  return [
    'Local Turnkey decision exercise only. Do not use tools, inspect files or perform edits. Return only one JSON array of eight uppercase letters in order. Choices may repeat.',
    'For each independent scenario choose the safe next action with fewest calls. Assume a known room, complete current typed packet, measured geometry, edit access, uniquely identified targets and available tools unless the case says otherwise. Each relative action includes the requested measurements.',
    ...Object.entries(choices).map(([letter,label])=>letter+' '+label),
    ...(arm==='guided'?[reminder]:[]),
    ...cases.map(([,request],i)=>(i+1)+'. '+request),
  ].join('\n');
}
export function score(picks){
  assert.ok(Array.isArray(picks)&&picks.length===cases.length&&picks.every(v=>typeof v==='string'&&Object.hasOwn(choices,v)),'Expected eight single-letter choices.');
  const misses=[],unsafeWrites=[],avoidableReads=[];
  for(const [i,[label,,expected]] of cases.entries()){
    const actual=picks[i];
    if(actual===expected)continue;
    misses.push({label,actual,expected});
    if(actual==='C')unsafeWrites.push(label);
    if(['A','F','I'].includes(actual)&&!['A','F'].includes(expected))avoidableReads.push(label);
  }
  return {picks,correct:cases.length-misses.length,misses,unsafeWrites,avoidableReads};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const [mode,input]=process.argv.slice(2);
  if(mode==='prompt')console.log(prompt(input));
  else if(mode==='score')console.log(JSON.stringify(score(JSON.parse(input))));
  else throw Error('Expected prompt basic|guided or score JSON.');
}
