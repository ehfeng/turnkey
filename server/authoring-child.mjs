import { parentPort,workerData } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sourceOid,sourcePath } from './source-paths.mjs';
import { compileSourceScene } from './authoring-scene.mjs';

const {repositoryPath,sourceCommit,blobRoot,state,draftPreview} = workerData;
try {
  if (!sourceOid(sourceCommit)) throw Error('A pinned Git commit is required.');
  const git = args => execFileSync('git',['--git-dir',repositoryPath,...args],{
    maxBuffer:32*1024*1024,timeout:8000,stdio:['ignore','pipe','pipe'],
    env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'}
  });
  const files = new Map();
  for (const entry of git(['ls-tree','-rz',sourceCommit]).toString().split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode,type,oid] = entry.slice(0,tab).split(' ');
    if (type==='blob' && ['100644','100755'].includes(mode)) files.set(entry.slice(tab+1),oid);
  }
  const read = path => {
    const oid = files.get(sourcePath(path));
    return oid ? git(['cat-file','blob',oid]) : null;
  };
  const changedPathsSince=baseline=>git(['diff','--no-renames','--name-only','-z',baseline,sourceCommit,'--']).toString().split('\0').filter(Boolean);
  const result = await compileSourceScene({state,read,draftPreview,changedPathsSince,readAsset:hash => readFile(join(blobRoot,hash))});
  parentPort.postMessage({result});
} catch (error) {
  parentPort.postMessage({error:String(error.message).slice(0,2048),details:error.details});
}
