// Recompute the study tables from the local, synthetic observations.
import {readFileSync} from 'node:fs';
const file=process.argv[2]??new URL('./observations.jsonl',import.meta.url);
const rows=readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(r=>!r.excluded);
const edits=rows.filter(r=>r.study==='edits'),plans=rows.filter(r=>r.study==='routing');
function median(values) {
  if(!values.length||values.some(v=>!Number.isFinite(v)))return null;
  const nums=values.toSorted((a,b)=>a-b);
  return (nums[Math.floor((nums.length-1)/2)]+nums[Math.floor(nums.length/2)])/2;
}
const stats=(group,keys)=>Object.fromEntries(keys.map(k=>[k,median(group.map(x=>x[k]))]));
function report(input,arms,keys) {
  const summary=[];
  const models=input.every(r=>r.model==='sol')?['sol']:['all','sol','terra'];
  for(const arm of arms) {
    for(const model of models) {
      const group=input.filter(r=>r.arm===arm&&(model==='all'||model===r.model));
      const grades=group.flatMap(r=>r.correct);
      summary.push({arm,model,runs:group.length,correct:grades.filter(Boolean).length+'/'+grades.length,...stats(group,keys)});
    }
  }
  console.table(summary);
}
console.log('Native edits. Median milliseconds and UTF-8 bytes');
report(edits,['lookup','full','compact','bundle','intent'],['ms','evidenceMs','contextBytes','outputBytes']);
console.log('Source decisions. Median per six-request batch');
report(plans,['full','compact','tuples','terse'],['ms','contextBytes','bytes']);
console.log('Paired native results. Positive means the second approach took less time.');
const pairs=[['lookup','full'],['full','compact'],['compact','intent'],['lookup','bundle'],['bundle','intent'],['lookup','intent']];
console.table(pairs.map(([first,second])=>{
  const diffs=[];
  for (const a of edits.filter(r=>r.arm===first&&r.correct)) {
    const b=edits.filter(r=>r.arm===second&&r.model===a.model&&r.variant===a.variant&&r.correct);
    if(b.length!==1)throw Error('Expected exactly one matching row for '+a.id+' in '+second);
    diffs.push(a.ms-b[0].ms);
  }
  return {first,second,matched:diffs.length,faster:diffs.filter(t=>t>0).length,medianSavedMs:median(diffs)};
}));
