// Replay Sol Medium offline. --archive includes the previous comparison. No model calls or live edits.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {sequence,replay} from './mixed-study.mjs';
import {requireSol} from './participant.mjs';

const enc=process.argv.includes('--tokens')?
  createRequire(import.meta.url)('js-tiktoken').getEncoding('o200k_base'):null;
const count=value=>enc.encode(JSON.stringify(value)).length;
const trials=readFileSync(new URL('./sol-effort.jsonl',import.meta.url),'utf8').trim()
  .split('\n').map(line=>JSON.parse(line));
const settings=process.argv.includes('--archive')?['low','medium']:['medium'],passes=[1,2];
assert.equal(trials.filter(r=>settings.includes(r.effort)).length,settings.length*passes.length*sequence.length);
const reference=new Map();
for(const effort of settings){
  let saves=0,refusals=0,inputTokens=0,commandTokens=0;
  for(const repeat of passes)for(const scenario of sequence){
    const trial=trials.find(r=>r.effort===effort&&r.repeat===repeat&&r.scenario===scenario);
    assert.ok(trial,'Missing '+[effort,repeat,scenario].join('/'));
    requireSol(trial.model);
    assert.equal(trial.arm,'fit');
    const {input,passed,saved,dispatched,issue}=await replay(trial);
    assert.ok(passed,issue);
    assert.equal(saved,scenario!=='tight');
    assert.equal(dispatched,saved);
    if(saved)saves++;else refusals++;
    if(enc){
      inputTokens+=count(input);
      commandTokens+=count(trial.proposal);
    }
    // Compare commands modulo the free choice of fresh cabinet instance IDs.
    const proposal=structuredClone(trial.proposal);
    proposal.run?.units.forEach((unit,i)=>{unit[0]='unit-'+i;});
    if(!reference.has(scenario))reference.set(scenario,{input,proposal});
    assert.deepEqual({input,proposal},reference.get(scenario));
  }
  console.log(JSON.stringify({model:'gpt-6.2-sol',effort,proposals:saves+refusals,saves,refusals,
    ...enc&&{inputTokens,commandTokens,total:inputTokens+commandTokens}}));
}
