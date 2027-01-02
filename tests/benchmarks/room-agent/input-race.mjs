// Pair two independent Sol clients, each with one attempt, on one full/short hosted run.
// Usage: node input-race.mjs ROOT ID sol-a|sol-b begin|edit|finish [quoted argument]
import {link,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {requireSol} from './participant.mjs';

const [root,id,agent,step,...args]=process.argv.slice(2);
const [firstClient,secondClient]=['sol-a','sol-b'];
if (!id || !/^[a-z0-9-]+$/.test(id) || ![firstClient,secondClient].includes(agent)) throw Error('Expected a trial ID and a Sol client label (sol-a or sol-b).');
const {plan}=JSON.parse(await readFile(join(root,'setup.json'),'utf8'));
const trial=plan.find(row=>row.id===id);
requireSol(trial?.model);
if (trial.race!==true || !trial.progressive || trial.contextMode!=='full' || trial.commandMode!=='short' || trial.structured) {
  throw Error('Expected a progressive full/short trial for paired Sol clients.');
}
const peer=agent===firstClient?secondClient:firstClient;
const dir=join(root,id);
const print=value=>console.log(JSON.stringify(value));

async function read(name) {
  try { return JSON.parse(await readFile(join(dir,name),'utf8')); }
  catch(error) { if (error.code!=='ENOENT') throw error; }
}
async function wait(name) {
  const until=Date.now()+180000;
  do {
    const value=await read(name);
    if (value!==undefined) return value;
    await pause(3);
  } while (Date.now()<until);
  throw Error('Timed out waiting for '+name);
}

// Only one complete file can win. The host can see neither a partial JSON
// document nor a later replacement, even if the clients arrive together.
async function first(source,dest) {
  try { await link(join(dir,source),join(dir,dest)); }
  catch(error) { if (error.code!=='EEXIST') throw error; }
}
async function publish(name,data) {
  const path=join(dir,name);
  await writeFile(path+'.tmp',JSON.stringify(data),{flag:'wx',mode:0o600});
  await link(path+'.tmp',path);
}

if (step==='begin') {
  const packet=await wait('intro');
  if (!packet.context?.furniture?.[0]?.id || !await read('variant')) throw Error('Expected a full room trial.');
  await publish('race-ready-'+agent,Date.now());
  await wait('race-ready-'+peer);
  await publish('race-clock-'+agent,Date.now());
  await first('race-clock-'+agent,'start');
  const released=Date.now();
  print(packet);
  await publish('race-release-'+agent,released);
} else if (step==='edit') {
  const at=Date.now(),raw=args.join(' ');
  const start=await read('start');
  if (!start || !await read('race-release-'+agent)) throw Error('Begin first.');
  const {parseEdit}=await import('./input-variants.mjs');
  const {context}=await read('intro');
  let valid=false;
  try {
    const {actions,clearances}=parseEdit(raw,'short',context);
    valid=actions.length===3 && clearances.length===2 && clearances.every(c=>c.minimumMm!==undefined);
  } catch {
    // Invalid input cannot win. Both clients still get the one shared result.
  }
  const name='race-edit-'+agent;
  await publish(name,{agent,at,raw,valid});
  if (valid) await first(name,'submission-1');
  // The slower client records the comparison off the critical path. If
  // concurrent publishers both see each other, they produce the same data.
  if (await read('race-edit-'+peer)) {
    const left=await sample(firstClient,start),right=await sample(secondClient,start);
    const winner=left.valid || right.valid ? (await wait('submission-1')).agent : null;
    await publish('race-summary-'+agent,{
      winner,skewMs:Math.abs(left.releaseMs-right.releaseMs),[firstClient]:left,[secondClient]:right
    });
    await first('race-summary-'+agent,'race-report');
  }
  if (!valid && !(await wait('race-edit-'+peer)).valid) print({error:'No eligible proposal. Trial stopped.'});
  else {
    const result=await wait('result-1');
    // Never expose the winner or host identifiers in the shared receipt.
    const {status,saved,displayMode,clearances}=result;
    print(result.error?{error:'No change. Trial stopped.'}:{status,saved,displayMode,clearances});
  }
} else if (step==='finish') {
  const at=Date.now(),reply=args.join(' ').trim();
  if (!reply || !await read('race-edit-'+agent) || !await read('result-1')) throw Error('Expected an edit receipt and reply.');
  await publish('race-finish-'+agent,{agent,at,reply});
  await first('race-finish-'+agent,'finish');
  console.log('Recorded');
} else throw Error('Unknown step.');

async function sample(who,start) {
  const {at,raw,valid}=await read('race-edit-'+who);
  return {releaseMs:(await read('race-release-'+who))-start,editMs:at-start,valid,bytes:Buffer.byteLength(raw)};
}
