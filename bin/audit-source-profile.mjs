// Inspect one local compiler profile. No project checkout or credentials needed.
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';

const count=n=>Number.isSafeInteger(n) && n>=0;
function report(input,{sort,paths}) {
  const result=input?.result?.structuredContent??input?.structuredContent??input;
  const profile=result?.profile??result;
  const {builderTimings,omittedBuilderTimings=0,incremental}=profile??{};
  const {eligible,reused,rebuilt,handoffHits=0,reason,parts}=incremental??{};
  const selected=rebuilt+reused+handoffHits;
  if(profile?.reusedBuildFrom) throw Error('Choose a fresh build instead of a saved scene.');
  if(!Array.isArray(builderTimings) || ![eligible,reused,rebuilt,handoffHits,omittedBuilderTimings].every(count) ||
      reused>eligible || eligible>selected || (eligible && (!Array.isArray(parts) || parts.length!==selected)))
    throw Error('Expected a compiler profile with incremental and builderTimings.');

  // A fallback can execute the same index twice. Attribute only the final
  // completed run, using its original selection index even after reordering.
  if(omittedBuilderTimings && ['boundary','module_budget'].includes(reason))
    throw Error('Truncated retry timings cannot identify the final shared runs.');
  const runs=new Map();
  for(const row of builderTimings) {
    if(row?.status!=='completed') continue;
    const {index,inputBytes,elapsedMs}=row;
    if(![index,inputBytes,elapsedMs].every(count) || index>=selected ||
        (eligible && parts[index]?.status!=='rebuilt')) throw Error('Inconsistent builder timing.');
    const execution=eligible && !parts[index].reason?'isolated':'shared';
    const {path,partId,scopeRoomId,roomId,assetId}=row;
    runs.set(index,{index,execution,inputBytes,elapsedMs,...(paths?{path,partId,scopeRoomId,roomId,assetId}:{})});
  }
  if(runs.size>rebuilt || runs.size+omittedBuilderTimings<rebuilt)
    throw Error('Incomplete compiler timings. Choose a successful build.');
  const ranked=[...runs.values()].sort((a,b)=>b[sort]-a[sort] || a.index-b.index);
  const totals=()=>({jobs:0,inputBytes:0,elapsedMs:0});
  const measured={isolated:totals(),shared:totals()};
  for(const row of ranked) {
    const group=measured[row.execution];
    group.jobs++;
    group.inputBytes+=row.inputBytes;
    group.elapsedMs+=row.elapsedMs;
  }
  const fallback=['ineligible','unconfigured','unresolved_dependency','boundary','module_budget'].includes(reason)?reason:undefined;
  return {eligible,reused,rebuilt,handoffHits,fallback,omittedBuilderTimings,excludedAttempts:builderTimings.length-runs.size,measured,ranked};
}

try {
  const {values}=parseArgs({options:{sort:{type:'string',default:'inputBytes'},paths:{type:'boolean'}}});
  if(!['inputBytes','elapsedMs'].includes(values.sort)) throw Error('Sort by inputBytes or elapsedMs.');
  let input;
  try {input=JSON.parse(readFileSync(0,'utf8'));}
  catch {throw Error('Read one private JSON profile from standard input.');}
  console.log(JSON.stringify(report(input,values),null,2));
} catch(error) {
  console.error(error.message);
  process.exitCode=1;
}
