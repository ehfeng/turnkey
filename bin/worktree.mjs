import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,rename,writeFile,lstat,realpath,rmdir} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {accountOrigin,savedToken,scriptToken} from './credentials.mjs';
import {sourcePath,readSourceText} from '../server/source-paths.mjs';

const usage = 'turnkey worktree <open|review|preview|commit> --directory PATH [--endpoint MCP_URL --project-id ID --branch NAME --path FILE_OR_DIRECTORY] [--annotation FILE] [--fast]';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export async function worktree(argv) {
  const {values,positionals} = parseArgs({args:argv,allowPositionals:true,options:{fast:{type:'boolean'},...Object.fromEntries(
    ['directory','endpoint','project-id','branch','path','annotation'].map(key=>[key,{type:'string'}]))}});
  const [command]=positionals;
  if (positionals.length!==1 || !['open','review','preview','commit'].includes(command) || !values.directory || (values.fast && command!=='preview')) throw Error(usage);
  const root = resolve(values.directory);
  const metadata = join(root,'.git','turnkey.json');
  const git = (...args) => execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:root,encoding:'utf8',stdio:'pipe'});
  const configured=values.endpoint ?? process.env.TURNKEY_MCP_URL ??
    (process.env.TURNKEY_ORIGIN ? accountOrigin()+'/mcp' : undefined);
  let session;
  if (command==='open') {
    const endpoint = configured;
    if (!endpoint || !values['project-id']) throw Error('Opening a working copy requires the endpoint and project ID.');
    // Only initialize a new directory. A failed checkout can be inspected without overwriting user files.
    await mkdir(root,{mode:0o700});
    git('init','-b','work');
    session={endpoint,projectId:values['project-id'],branch:values.branch??'main',path:sourcePath(values.path??'',true),files:{}};
  } else session=JSON.parse(await readFile(metadata,'utf8'));
  const endpoint = new URL(session.endpoint);
  if (endpoint.username||endpoint.password||endpoint.hash||endpoint.search ||
      (endpoint.protocol!=='https:' && !(endpoint.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)))) {
    throw Error('Use an HTTPS MCP endpoint or a local loopback endpoint.');
  }
  // Never choose credentials based solely on the editable checkout metadata.
  if ((configured || process.env.TURNKEY_MCP_TOKEN) && configured!==session.endpoint)
    throw Error('Set TURNKEY_MCP_URL to the checkout endpoint.');
  const supplied=scriptToken(endpoint,{explicitWorktreeEndpoint:values.endpoint===session.endpoint});
  const useAccount=!supplied && endpoint.protocol==='https:' && configured===session.endpoint &&
    endpoint.href===endpoint.origin+'/mcp';
  const call=async(name,args)=>{
    const token=supplied || (useAccount ? await savedToken(endpoint.origin) : undefined);
    const response=await fetch(endpoint,{method:'POST',redirect:'error',
      headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId:session.projectId,...args}}})});
    const rpc=await response.json();
    if (!response.ok || rpc.error || rpc.result?.isError) throw Object.assign(Error(rpc.error?.message ?? rpc.result?.content?.[0]?.text ?? ('MCP status '+response.status)),{confirmed:true});
    return rpc.result.structuredContent;
  };
  async function save() {
    const tmp=metadata+'.'+randomUUID();
    await writeFile(tmp,JSON.stringify(session),{flag:'wx',mode:0o600});await rename(tmp,metadata);
  }
  const version=()=>({workingCopyId:session.workingCopyId,draftVersion:session.draftVersion});
  if (command==='open') {
    const {branches}=await call('list_branches',{});
    const head=branches.find(row=>row.name===session.branch)?.headRevisionId;
    if (!head) throw Error('Unknown branch '+session.branch);
    Object.assign(session,await call('open_working_copy',{branch:session.branch,fromRevisionId:head,operationId:randomUUID()}));
    async function loadFile(path,mode) {
      const chunks=[];
      for(let start=1;;start+=1000) {
        const row=await call('read_working_file',{...version(),path,startLine:start,maxLines:1000});
        if(row.binary) return; // Large binary assets remain pinned in the remote tree.
        chunks.push(row.text);
        if(start+999>=row.totalLines) break;
      }
      const bytes=Buffer.from(chunks.join('\n'));
      await mkdir(dirname(join(root,path)),{recursive:true});
      await writeFile(join(root,path),bytes,{flag:'wx',mode:mode==='100755'?0o700:0o600});
      session.files[path]=digest(bytes);
    }
    async function walk(directory) {
      let cursor;
      do {
        const page=await call('list_working_files',{...version(),directory,...(cursor?{cursor}:{})});
        for(const entry of page.entries) {
          const name=sourcePath(directory?directory+'/'+entry.name:entry.name);
          if(entry.type==='tree') await walk(name);
          else if(entry.type==='blob' && ['100644','100755'].includes(entry.mode)) await loadFile(name,entry.mode);
        }
        cursor=page.nextCursor;
      }while(cursor);
    }
    if(session.path) {
      const parent=session.path.split('/').slice(0,-1).join('/');
      let cursor,entry;
      do {
        const page=await call('list_working_files',{...version(),directory:parent,...(cursor?{cursor}:{})});
        entry=page.entries.find(item=>item.name===session.path.split('/').at(-1));
        cursor=page.nextCursor;
      }while(!entry && cursor);
      if(!entry) throw Error('Unknown checkout path '+session.path);
      if(entry.type==='tree') await walk(session.path);
      else if(['100644','100755'].includes(entry.mode)) await loadFile(session.path,entry.mode);
      else throw Error('Select a regular source file or directory.');
    } else await walk('');
    git('add','--force','--all');git('-c','user.name=Turnkey','-c','user.email=checkout@turnkey.invalid','commit','--allow-empty','-m','Open '+session.branch+' at '+session.baseRevisionId);
    await save();return {directory:root,...version(),baseRevisionId:session.baseRevisionId,sourceCommit:session.sourceCommit};
  }
  // Journal an entire batch before sending it. A lost response replays the
  // same bytes and operation ID even after the author has edited the file again.
  async function publishPending() {
    const p=session.pending;
    if (!p) return;
    let result;
    try {result=await call(p.name,p.args);}
    catch(error) {
      if(error.confirmed) {delete session.pending;await save();}
      throw error;
    }
    if(p.name==='commit_working_copy') session.committed=result;
    else {
      session.draftVersion=result.draftVersion;
      for(const [path,hash] of p.hashes) {
        if(hash===null) delete session.files[path];else session.files[path]=hash;
      }
    }
    delete session.pending;await save();
  }
  const lock=await mkdir(metadata+'.lock').then(()=>true).catch(()=>false);
  if(!lock) throw Error('Another checkout operation is active. Inspect the checkout lock if an earlier process was interrupted.');
  try {
    await publishPending();
    const paths=git('ls-files','--cached','--others','--exclude-standard','-z').split('\0').filter(Boolean);
    const differences=[];
    const realRoot=await realpath(root);
    for(const path of new Set([...Object.keys(session.files),...paths])) {
      sourcePath(path);
      if(session.path && path!==session.path && !path.startsWith(session.path+'/')) throw Error('Path outside this sparse checkout: '+path);
      let bytes;
      try {
        const target=join(root,path);
        if (!(await lstat(target)).isFile() || await realpath(target)!==join(realRoot,path)) throw Error('Expected a regular project file: '+path);
        bytes=await readFile(target);
      } catch(error) {if(error.code!=='ENOENT') throw error;}
      const hash=bytes ? digest(bytes) : null;
      if(hash===(session.files[path]??null)) continue;
      const text=bytes && readSourceText(bytes);
      if(bytes && (text===null || bytes.length>1024*1024)) throw Error('Use a project attachment for binary or large files: '+path);
      differences.push({path,bytes,hash,text});
    }
    if (session.committed) {
      if (!differences.length && command==='commit') return session.committed;
      const base=session.committed.revisionId;
      const next=await call('open_working_copy',{branch:session.branch,fromRevisionId:base,operationId:'continue-'+session.workingCopyId+'-'+base});
      Object.assign(session,next);
      delete session.committed;
      await save();
    }
    const edits=[],hashes=[];
    async function sendBatch() {
      if(!edits.length) return;
      session.pending={name:'edit_working_files',args:{workingCopyId:session.workingCopyId,expectedDraftVersion:session.draftVersion,operationId:randomUUID(),edits:edits.splice(0)},hashes:hashes.splice(0)};
      await save();await publishPending();
    }
    for(const {path,bytes,hash,text} of differences) {
      edits.push(bytes?{op:'write',path,text}:{op:'delete',path});hashes.push([path,hash]);
      if(edits.length===20 || Buffer.byteLength(JSON.stringify(edits))>256*1024) await sendBatch();
    }
    await sendBatch();
    if(command==='preview') return await call('preview_working_copy',values.fast ? {...version(),view:{backgroundValidation:true}} : version());
    const review=await call('review_working_copy',version());
    if(command==='review') return review;
    if(!values.annotation) throw Error('Supply --annotation with a JSON file containing intent and summaries.');
    const {intent,summaries}=JSON.parse(await readFile(values.annotation,'utf8'));
    session.pending={name:'commit_working_copy',args:{workingCopyId:session.workingCopyId,expectedDraftVersion:session.draftVersion,
      expectedHeadRevisionId:session.baseRevisionId,reportId:review.reportId,intent,summaries,operationId:randomUUID()}};
    await save();
    try { await publishPending(); }
    catch(error) {
      // Keep the operation for ambiguous transport failures. An explicit
      // rejection can be retried with a corrected annotation or draft.
      if(error.confirmed) {delete session.pending;await save();}
      throw error;
    }
    return session.committed;
  } finally {
    await rmdir(metadata+'.lock');
  }
}
