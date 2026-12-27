// Git plumbing operates on objects and a private index. It never checks out or
// executes project files and never moves the author's branch.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectError } from '../shared/project.mjs';
import { sourceOid, sourcePath, applyFileEdits } from './source-paths.mjs';

function runGit(directory, args, {input, env = {}, allowFailure = false} = {}) {
  return new Promise((resolve,reject) => {
    const proc = spawn('git', ['-c','core.hooksPath=/dev/null','--git-dir',directory,...args], {
      env:{PATH:process.env.PATH,LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',...env},
      stdio:['pipe','pipe','pipe']
    });
    const out=[], err=[];
    proc.on('error',reject);
    proc.stdout.on('data',b=>out.push(b));
    proc.stderr.on('data',b=>err.push(b));
    proc.on('close',code=>{
      if (code && !allowFailure) return reject(new Error('Git '+args[0]+' failed: '+Buffer.concat(err).toString().slice(0,1000)));
      resolve({code,bytes:Buffer.concat(out)});
    });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(input);
  });
}
const textResult = result => result.bytes.toString().trim();
const entries = bytes => bytes.toString().split('\0').filter(Boolean).map(line=>{
  const tab=line.indexOf('\t');
  const [mode,type,oid]=line.slice(0,tab).split(' ');
  return {path:line.slice(tab+1), mode,type,oid};
});
function assertCommit(id) {
  if (!sourceOid(id)) throw projectError(400,'invalid_source_commit','An exact Git commit is required.');
  return id;
}
export function createGitSourceRepository({directory,id,initialCommit,entrypoints = [],attachment}) {
  const git=(args,opts)=>runGit(directory,args,opts);
  const commit = async (tree,parents) => {
    const env={GIT_AUTHOR_NAME:'Turnkey',GIT_AUTHOR_EMAIL:'source@turnkey.invalid',GIT_COMMITTER_NAME:'Turnkey',GIT_COMMITTER_EMAIL:'source@turnkey.invalid'};
    const oid=textResult(await git(['commit-tree',tree,...parents.flatMap(p=>['-p',p]),'-m','Store Turnkey source snapshot'],{env}));
    await git(['update-ref','refs/turnkey/snapshots/'+oid,oid]);
    return oid;
  };
  async function readFiles(commitId,paths,maxBytes=Infinity) {
    const commit=assertCommit(commitId);
    const refs=paths.map(path=>commit+':'+sourcePath(path));
    // Resolve the pinned paths together. Only request bodies within the
    // per-file budget, by the exact blob IDs reported by the first command.
    const metadata=await git(['cat-file','--batch-check'],{input:refs.join('\n')+'\n'});
    const lines=metadata.bytes.toString().split('\n'),selected=[];
    const files=paths.map((_,i)=>{
      const row=/^([a-f0-9]{40}) blob (\d+)$/.exec(lines[i]);
      if(!row) throw projectError(404,'source_not_found','File was not found.');
      const byteLength=Number(row[2]);
      if(byteLength<=maxBytes) selected.push([i,row[1]]);
      return {byteLength};
    });
    if(!selected.length) return files;
    const {bytes}=await git(['cat-file','--batch'],{input:selected.map(([,oid])=>oid+'\n').join('')});
    let offset=0;
    for(const [index,oid] of selected) {
      const file=files[index],header=oid+' blob '+file.byteLength+'\n';
      const start=offset+header.length,end=start+file.byteLength;
      if(bytes.toString('utf8',offset,start)!==header || bytes[end]!==10) throw Error('Invalid Git blob batch.');
      file.bytes=bytes.subarray(start,end);
      offset=end+1;
    }
    return files;
  }
  async function read(commitId,path,maxBytes) {
    return (await readFiles(commitId,[path],maxBytes))[0].bytes??null;
  }
  return {
    id,initialCommit:assertCommit(initialCommit),entrypoints,read,readFiles,readLimited:read,
    async list(commitId,directoryPath='') {
      sourcePath(directoryPath,true);
      const ref=assertCommit(commitId)+(directoryPath?':'+directoryPath: '^{tree}');
      if (textResult(await git(['cat-file','-t',ref],{allowFailure:true}))!=='tree') throw projectError(404,'source_not_found','Directory was not found.');
      return entries((await git(['ls-tree','-z',ref])).bytes).map(({path,type,oid,mode})=>({name:path,type,oid,mode}));
    },
    async recordsIndependent(state,previousRecords) {
      const {compileSourceInWorker}=await import('./authoring-local.mjs');
      const result=await compileSourceInWorker({repositoryPath:directory,sourceCommit:assertCommit(state.source.commit),
        inspectRecords:true,state,previousRecords});
      return result.independent===true;
    },
    async changes(base,tip) {
      return (await git(['diff','--name-only','-z','--no-renames',assertCommit(base),assertCommit(tip),'--'])).bytes.toString().split('\0').filter(Boolean);
    },
    async edit(base,edits) {
      const prev=new Map(entries((await git(['ls-tree','-r','-z',assertCommit(base)])).bytes).map(r=>[r.path,{mode:r.mode,oid:r.oid}]));
      const files=await applyFileEdits(prev,edits,{
        readBlob:async oid=>(await git(['cat-file','blob',oid])).bytes,
        writeBlob:async bytes=>textResult(await git(['hash-object','-w','--stdin'],{input:bytes})),attachment
      });
      const dir=await mkdtemp(join(tmpdir(),'turnkey-source-index-'));
      try {
        const env={GIT_INDEX_FILE:join(dir,'index')};
        const rows=Array.from(files,([path,{mode,oid}])=>mode+' '+oid+'\t'+path+'\0');
        await git(['update-index','-z','--index-info'],{env,input:rows.join('')});
        return await commit(textResult(await git(['write-tree'],{env})),[base]);
      } finally { await rm(dir,{recursive:true,force:true}); }
    },
    async merge(base,target,tip) {
      [base,target,tip].forEach(assertCommit);
      if (target===base || target===tip) return {commit:tip};
      if (tip===base) return {commit:target};
      const result=await git(['merge-tree','--write-tree','--name-only','-z','--merge-base='+base,target,tip],{allowFailure:true});
      const [tree,...paths]=result.bytes.toString().split('\0');
      if (!sourceOid(tree) || result.code>1) throw new Error('The installed Git could not prepare the source merge.');
      if (result.code) return {conflicts:paths.slice(0,paths.indexOf('')).map(path=>({kind:'source',path}))};
      return {commit:await commit(tree,[target,tip])};
    }
  };
}

export async function localSourceHead(directory) {
  return textResult(await runGit(directory,['rev-parse','--verify','HEAD^{commit}']));
}

// Trusted Node side of the Artifacts Git transport. Deploy behind a private
// authenticated service binding. Callers supply a per-project remote allowlist.
export function createArtifactsGitWorker({allowedRemote,resolveAttachment}) {
  if(typeof allowedRemote!=='function') throw new TypeError('Configure an exact project repository allowlist.');
  return async function operate({operation,args,repositoryId,remote,token}) {
    const url=new URL(remote);
    if(url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
       !(await allowedRemote(repositoryId,remote)) || typeof token!=='string' || /[\r\n]/.test(token)) throw new Error('Unexpected Artifacts remote or credential.');
    if(!['edit','merge','changes','inspectRecords'].includes(operation)) throw new Error('Unsupported Git worker operation.');
    const directory=await mkdtemp(join(tmpdir(),'turnkey-artifacts-'));
    try {
      await runGit(directory,['init','--bare']);
      // Auth headers stay in the child environment and cannot leak into a shell
      // command or a stored remote URL. Do not follow HTTP redirects with them.
      const env={GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'http.extraHeader',GIT_CONFIG_VALUE_0:'Authorization: Bearer '+token,
        GIT_CONFIG_KEY_1:'http.followRedirects',GIT_CONFIG_VALUE_1:'false'};
      const commits=[args.base,...(operation==='merge'?[args.target,args.tip]:operation==='changes'?[args.tip]:[])].map(assertCommit);
      if(operation==='edit' && args.changesFrom!==undefined) commits.push(assertCommit(args.changesFrom));
      // Fetch only the commits needed by this operation. Git merge uses the
      // retained explicit merge base; unrelated project refs can remain remote.
      await runGit(directory,['fetch','--no-tags',remote,...new Set(commits)],{env});
      const repo=createGitSourceRepository({id:repositoryId,directory,initialCommit:args.base,
        attachment:resolveAttachment && (sha=>resolveAttachment(repositoryId,sha))});
      if(operation==='inspectRecords') {
        if(args.state.source.commit!==args.base) throw Error('Mismatched inspection commit.');
        return {commit:args.base,independent:await repo.recordsIndependent(args.state,args.previousRecords)};
      }
      if(operation==='changes') return await repo.changes(args.base,args.tip);
      const result=operation==='edit' ? await repo.edit(args.base,args.edits) : await repo.merge(args.base,args.target,args.tip);
      const next=operation==='edit' ? result : result.commit;
      // The draft's original base can differ from the parent of this edit.
      // Diff the final tree here while both commits are still available.
      const changedPaths=operation==='edit' && args.changesFrom!==undefined
        ? await repo.changes(args.changesFrom,next) : undefined;
      if(next) await runGit(directory,['push',remote,next+':refs/heads/turnkey/snapshots/'+assertCommit(next)],{env});
      return changedPaths ? {commit:next,changedPaths} : result;
    } finally {await rm(directory,{recursive:true,force:true});}
  };
}

// The private compiler receives a new empty directory for each build. Only the
// pinned commit is read by the VM; no repository configuration or hooks run.
export async function fetchArtifactsSource(directory,{remote,token,commit},allowed) {
  assertCommit(commit);
  const url=new URL(remote);
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash || !allowed(remote) ||
      typeof token!=='string' || /[\r\n]/.test(token)) throw new Error('Unexpected Artifacts repository.');
  await runGit(directory,['init','--bare']);
  const env={GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'http.extraHeader',GIT_CONFIG_VALUE_0:'Authorization: Bearer '+token,GIT_CONFIG_KEY_1:'http.followRedirects',GIT_CONFIG_VALUE_1:'false'};
  await runGit(directory,['fetch','--no-tags',remote,commit],{env});
  if(textResult(await runGit(directory,['rev-parse','FETCH_HEAD^{commit}']))!==commit) throw new Error('Remote source did not match the requested commit.');
}
