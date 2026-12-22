import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,delimiter} from 'node:path';
import test from 'node:test';
import {SourceCompute} from '../server/source-container.mjs';
import {runtimeSetup} from './fixtures/runtime-setup.mjs';

test('verified compiler archives skip npm only with matching, usable preinstalled dependencies',async t=>{
  const root=mkdtempSync(join(tmpdir(),'turnkey-setup-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {command:script}=await runtimeSetup(SourceCompute);
  for(const [name,command] of [['git','exit 0'],['apt-get','exit 99'],['npm','echo "fallback $@"']])
    writeFileSync(join(root,name),'#!/bin/sh\n'+command+'\n',{mode:0o755});
  const run=(name,platform,usable=true,badDigest=false)=>{
    const cwd=join(root,name),source=join(cwd,'source');
    mkdirSync(source,{recursive:true});
    writeFileSync(join(source,'package.json'),'{"private":true}');
    if(platform) {
      writeFileSync(join(source,'.runtime-platform'),platform);
      for(const binding of ['rolldown','lightningcss']) {
        const folder=join(source,'node_modules',binding);
        mkdirSync(folder,{recursive:true});
        writeFileSync(join(folder,'index.js'),usable?'module.exports={}':'throw Error("bad binding")');
      }
    }
    const input=execFileSync('tar',['-czf','-','-C',source,'.']);
    const digest=createHash('sha256').update(input).digest('hex');
    return spawnSync('sh',['-c',script],{cwd,input,encoding:'utf8',env:{PATH:root+delimiter+process.env.PATH,
      TURNKEY_INSTALL_CHROMIUM:'0',TURNKEY_RUNTIME_SHA256:badDigest?'0'.repeat(64):digest}});
  };
  const current=process.platform+'-'+process.arch;
  const fast=run('fast',current);
  assert.equal(fast.status,0,fast.stderr);
  assert.doesNotMatch(fast.stdout,/fallback/);
  for(const result of [run('legacy'),run('mismatch','other-platform'),run('broken',current,false)]) {
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/fallback ci --ignore-scripts --no-audit --no-fund --omit=dev/);
  }
  const invalid=run('invalid',current,true,true);
  assert.notEqual(invalid.status,0);
  assert.doesNotMatch(invalid.stdout,/fallback/);
});
