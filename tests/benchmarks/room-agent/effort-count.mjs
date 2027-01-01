// Standalone offline analysis. See effort.md for dependencies and inputs.
// node effort-count.mjs [INPUT_DIR SAVE_DIR PARALLEL_DIR]
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {readRows} from './input-summary.mjs';
import {trial} from './effort-packet.mjs';
import {replay} from './receipt-only.mjs';
const require=createRequire(import.meta.url);
const {getEncoding}=require('js-tiktoken');
const enc=getEncoding('o200k_base');
const count=s=>enc.encode(s).length;
const load=name=>readRows(new URL(name+'.jsonl',import.meta.url));
const sources=['input','save','parallel'];
const dirs=process.argv.slice(2);
assert.ok(dirs.length===0||dirs.length===sources.length);
const emit=row=>console.log(JSON.stringify(row));

// Count each task payload once. No billing inference, implicit tool schemas,
// hidden reasoning, shell commands, transport wrappers or repeated history.
for(const [i,dir] of dirs.entries()){
  const study=sources[i];
  for(const row of load(study+'-observations')){
    if(row.excluded)continue;
    const {id,scenario,model,contextMode,commandMode}=row;
    assert.ok(row.verified&&row.attempts===1&&row.firstTry&&/^[a-z]+[0-9]+$/.test(id),id);
    const get=name=>JSON.parse(readFileSync(join(dir,id,name),'utf8'));
    const prompt=JSON.stringify(get('intro')),command=get('submission-1').raw;
    const result=JSON.stringify(get('result-1')),reply=get('finish').reply;
    assert.equal(row.promptBytes,Buffer.byteLength(prompt));
    assert.equal(row.editBytes,Buffer.byteLength(command));
    assert.equal(row.reply,reply);
    assert.equal(JSON.parse(result).saved,scenario!=='blocked');
    assert.ok(scenario==='blocked'?row.saved===false&&row.status==='blocked':row.posesOK&&row.gapsOK);
    emit({study,id,model,scenario,contextMode,commandMode,prompt:count(prompt),command:count(command),
      result:count(result),reply:count(reply)});
  }
}
const local=[];
for(const {id,scenario,model,command} of load('effort-submissions')){
  const {packet,parse}=await trial(scenario);
  const raw=JSON.stringify(command);
  const {saved}=await replay(scenario,parse(raw));
  assert.equal(saved,scenario!=='blocked');
  local.push({study:'local',id,model,scenario,contextMode:'compact',commandMode:'compact',
    prompt:count(JSON.stringify(packet)),command:count(raw),result:0,reply:0});
}
if(!dirs.length)assert.deepEqual(local,load('effort-counts').filter(r=>r.study==='local'));
else local.forEach(emit);
