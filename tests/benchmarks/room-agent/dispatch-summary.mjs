// node dispatch-summary.mjs [--json]
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {median,readRows} from './input-summary.mjs';

const summarize=(rows,metrics)=>Object.fromEntries(
  Object.entries(metrics).map(([name,get])=>[name,median(rows.map(get))]));
const ms=x=>Number.isFinite(x)&&x>=0;
const modes=['rr','rw','wr','ww'];

export function summary(probes,pairs){
  assert.equal(new Set(probes.map(p=>p.id)).size,probes.length);
  assert.deepEqual(probes.map(p=>p.delay).sort((a,b)=>a-b),[200,200,800,800,1400,1400]);
  for(const p of probes){
    assert.ok(p.id&&p.verified===true&&['prior','new'].includes(p.saw));
    assert.ok([p.checkMs,p.writeMs,p.readSentMs,p.readDoneMs].every(ms)&&Number.isFinite(p.createdMs),p.id);
    assert.ok(p.readSentMs<p.writeMs&&p.readSentMs<p.readDoneMs,p.id);
  }
  const fresh={n:probes.length,newHead:probes.filter(p=>p.saw==='new').length,
    readAfterWrite:probes.filter(p=>p.readDoneMs>p.writeMs).length,
    ...summarize(probes,{
      checkMs:p=>p.checkMs,writeMs:p=>p.writeMs,readMs:p=>p.readDoneMs-p.readSentMs,
      readEndMinusWriteEndMs:p=>p.readDoneMs-p.writeMs,
      writeEndMinusCreationUtcMs:p=>p.writeMs-p.createdMs,
    })};
  for(const {modes:kind,first,second,verified} of pairs){
    assert.ok(modes.includes(kind)&&verified===true);
    assert.ok([first.sent,first.end,second.sent,second.end].every(ms));
    assert.ok(first.sent<second.sent&&second.sent<first.end&&second.sent<second.end);
  }
  const concurrent=modes.map(kind=>{
    const rows=pairs.filter(p=>p.modes===kind);
    assert.deepEqual(rows.map(p=>p.round).sort(),[1,2,3]);
    return {modes:kind,n:rows.length,secondFirst:rows.filter(p=>p.second.end<p.first.end).length,
      ...summarize(rows,{
        startGapMs:p=>p.second.sent-p.first.sent,firstMs:p=>p.first.end-p.first.sent,
        secondMs:p=>p.second.end-p.second.sent,
        bothMs:p=>Math.max(p.first.end,p.second.end)-p.first.sent,
        endGapMs:p=>p.second.end-p.first.end,
      })};
  });
  return {fresh,concurrent};
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const load=name=>readRows(new URL(name,import.meta.url));
  const report=summary(load('dispatch-observations.jsonl'),load('dispatch-pairs.jsonl'));
  if(process.argv.includes('--json'))console.log(JSON.stringify(report));
  else{
    console.table([report.fresh]);
    console.table(report.concurrent);
  }
}
