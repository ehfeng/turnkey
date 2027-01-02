// Planning only, with no access to a home or design tool.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {full,compact,terse,tuples,grade,expand,unpack} from './routing.mjs';
import {requireSol} from './participant.mjs';

const [id,cmd,arg,requestedModel]=process.argv.slice(2);
if(!/^[a-z0-9-]{1,40}$/.test(id))throw Error('Use a fresh lowercase trial ID');
const file=join(tmpdir(),'turnkey-routing-'+id+'.json'),prompts={full,compact,terse,tuples};
if(cmd==='setup'&&Object.hasOwn(prompts,arg)){
  const model=requireSol(requestedModel);
  writeFileSync(file,JSON.stringify({id,model,arm:arg}),{flag:'wx',mode:0o600});
}else{
  const row=JSON.parse(readFileSync(file));
  if(cmd!=='report')requireSol(row.model);
  if(cmd==='begin'&&!row.start){
    const text=prompts[row.arm];
    row.contextBytes=Buffer.byteLength(text);
    row.start=Date.now();
    console.log(text);
  }else if(cmd==='answer'&&row.start&&!row.ms){
    row.ms=Date.now()-row.start;
    row.answer=arg;
    row.bytes=Buffer.byteLength(arg??'');
    let result;
    try {result=JSON.parse(arg);} catch {result=null;}
    row.correct=grade(row.arm==='terse'?expand(result):row.arm==='tuples'?unpack(result):result);
    console.log('Recorded');
  }else if(cmd==='report'){
    console.log(JSON.stringify(row));
    process.exit();
  }else throw Error('Use setup, begin, then answer exactly once.');
  writeFileSync(file,JSON.stringify(row));
}
