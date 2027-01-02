import {nextPacket,sequence,arms} from './mixed-study.mjs';
import {writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const [dir,arm,model,submission]=process.argv.slice(2);
assert.ok(arms.includes(arm)&&['sol','terra'].includes(model));
const path=i=>join(dir,[arm,model,i].join('-')+'.json');
let i=sequence.findIndex((_,index)=>!existsSync(path(index)));
if(i<0)throw Error('Already complete');
if(submission){
  const proposal=JSON.parse(submission);
  writeFileSync(path(i),JSON.stringify({arm,model,scenario:sequence[i],proposal})+'\n',{flag:'wx'});
  i++;
}
if(i===sequence.length) console.log('Complete');
else {
  const raw=JSON.stringify(await nextPacket(arm,sequence[i]));
  writeFileSync(path(i)+'.input',raw);
  console.log(raw);
}
