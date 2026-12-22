import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import test from 'node:test';
import {SourceCompute} from '../server/source-container.mjs';
import {runtimeSetup} from './fixtures/runtime-setup.mjs';

test('fresh OS provisioning overlaps runtime transfer and both must finish before npm',async t=>{
  const root=mkdtempSync(join(tmpdir(),'turnkey-provisioning-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const tool=(name,text)=>writeFileSync(join(root,name),'#!/bin/sh\nset -eu\n'+text+'\n',{mode:0o755});
  tool('git','exit 0');
  tool('npm','echo "npm" >> ../trace');
  // Supply the archive only after apt starts, and complete the install only
  // after extraction. Serial setup in either order cannot pass both gates.
  tool('apt-get',`echo "$@" >> trace
if [ "$2" = update ]; then
  echo ready
else
  for n in 1 2 3 4 5 6 7 8 9 10; do
    if [ -f ./runtime/package.json ]; then exit "$INSTALL_EXIT"; fi
    sleep 0.1
  done
  exit 9
fi`);
  writeFileSync(join(root,'package.json'),'{"private":true}');
  const archive=execFileSync('tar',['-czf','-','-C',root,'package.json']);
  const digest=createHash('sha256').update(archive).digest('hex');
  const {command,env}=await runtimeSetup(SourceCompute,digest);
  for(const install of [0,17]) {
    const cwd=join(root,String(install));
    mkdirSync(cwd);
    const child=spawn('sh',['-c',command.replaceAll('/usr/bin/chromium','./missing-browser')],{
      cwd,timeout:5000,env:{...env,PATH:root+delimiter+process.env.PATH,
        TURNKEY_INSTALL_CHROMIUM:'1',INSTALL_EXIT:String(install)}
    });
    child.stdout.once('data',()=>child.stdin.end(archive));
    const [status]=await once(child,'close');
    assert.equal(status,install);
    const calls=readFileSync(join(cwd,'trace'),'utf8').trim().split('\n');
    assert.deepEqual(calls,['-qq update','-qq install -y chromium',...install===0?['npm']:[]]);
  }
});
