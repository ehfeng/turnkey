import {requireSol} from './participant.mjs';
import {nextPacket,sequence,arms} from './mixed-study.mjs';
import {writeFileSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const [dir,arm,model,submission]=process.argv.slice(2);
requireSol(model);
assert.ok(arms.includes(arm));
const path=i=>join(dir,[arm,model,i].join('-')+'.json');
let i=sequence.findIndex((_,index)=>!existsSync(path(index)));
if(i<0)throw Error('Already complete');
if(submission){
  assert.ok(existsSync(path(i)+'.input'),'Read the current request before submitting.');
  const proposal=JSON.parse(submission);
  writeFileSync(path(i),JSON.stringify({arm,model,scenario:sequence[i],proposal})+'\n',{flag:'wx'});
  i++;
}
if(i===sequence.length) console.log('Complete');
else {
  const input=path(i)+'.input';
  if(!existsSync(input))writeFileSync(input,JSON.stringify(await nextPacket(arm,sequence[i])),{flag:'wx'});
  console.log(readFileSync(input,'utf8'));
}
