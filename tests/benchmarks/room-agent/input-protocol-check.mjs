// node --test tests/benchmarks/room-agent/input-protocol-check.mjs
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const run=promisify(execFile);
const packet={context:{scope:'native',editPath:'typed',canEdit:true,stale:false,
  constraints:[],relatedDecisions:[],unchecked:[],furniture:['desk','seat','lamp'].map(id=>({id}))}};
const command='toward seat desk 200, turn desk 90, toward lamp seat 100, gap seat desk 400, gap lamp seat 200';

function fixture(t,trial={}){
  const root=mkdtempSync(join(tmpdir(),'input-protocol-')),dir=join(root,'office');
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  mkdirSync(dir);
  const send=(name,value)=>{
    writeFileSync(join(dir,name+'.tmp'),JSON.stringify(value));
    renameSync(join(dir,name+'.tmp'),join(dir,name));
  };
  writeFileSync(join(root,'setup.json'),JSON.stringify({plan:[{id:'office',model:'sol',
    progressive:true,contextMode:'full',commandMode:'short',...trial}]}));
  send('intro',packet);
  send('variant',{context:'full',command:'short'});
  const cli=async (...args)=>{
    const script=['begin','edit','finish','measure'].includes(args[0])?'hosted-run.mjs':'input-race.mjs';
    const {stdout}=await run(process.execPath,[join(import.meta.dirname,script),root,'office',...args],{timeout:6000});
    return JSON.parse(stdout);
  };
  async function read(name){
    const path=join(dir,name),until=Date.now()+5000;
    while(!existsSync(path)&&Date.now()<until)await delay(5);
    return JSON.parse(readFileSync(path,'utf8'));
  }
  return {dir,cli,send,read};
}

test('begin publishes a complete timestamp once and rejects a duplicate',async t=>{
  const {cli,read}=fixture(t);
  const [intro,start]=await Promise.all([cli('begin'),read('start')]);
  assert.deepEqual(intro,packet);
  assert.ok(Number.isSafeInteger(start)&&start>0);
  await assert.rejects(cli('begin'),/EEXIST/);
  assert.equal(await read('start'),start);
});

test('live clients reject an archived model label before publishing a start',async t=>{
  const {cli,dir}=fixture(t,{model:'terra'});
  await assert.rejects(cli('begin'),/Sol/);
  await assert.rejects(cli('sol-a','begin'),/Sol/);
  await assert.rejects(cli('measure'),/Sol/);
  assert.equal(existsSync(join(dir,'start')),false);
});

for(const malformed of [false,true]){
  test(malformed?'malformed first edit cannot win':'two eligible clients share a single submission',async t=>{
    const {cli,send,read,dir}=fixture(t,{race:true});
    const agents=['sol-a','sol-b'];
    await assert.rejects(cli('begin'),/paired Sol clients/);
    assert.deepEqual(await Promise.all(agents.map(a=>cli(a,'begin'))),[packet,packet]);
    const expected={status:'pass',saved:true,displayMode:'saved',clearances:[{distanceMm:450},{distanceMm:250}]};
    async function host(){
      const submission=await read('submission-1');
      assert.equal(submission.valid,true);
      send('result-1',{...expected,projectId:'private',winner:submission.agent});
      return submission;
    }
    async function secondEdit(){
      if(malformed)assert.equal((await read('race-edit-sol-a')).valid,false);
      return cli('sol-b','edit',command);
    }
    const [first,second,submission]=await Promise.all([
      cli('sol-a','edit',malformed?'turn desk ???':command.replace('90','+90')),secondEdit(),host(),
    ]);
    assert.deepEqual([first,second],[expected,expected]);
    assert.deepEqual(readdirSync(dir).filter(name=>/^submission-\d+$/.test(name)),['submission-1']);
    assert.deepEqual(await read('submission-1'),submission);
    const report=await read('race-report');
    assert.equal(report.winner,submission.agent);
    assert.equal(report['sol-a'].valid,!malformed);
    assert.equal(report['sol-b'].valid,true);
    if(malformed)assert.equal(report.winner,'sol-b');
  });
}
