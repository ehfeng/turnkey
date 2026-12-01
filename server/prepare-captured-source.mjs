import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { sourceOid } from './source-paths.mjs';

const workspaceRoot='turnkey-parts';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function partName(id) {
  return String(id).replace(/[^A-Za-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,54)+'-'+digest(id).slice(0,12);
}

// Prepare off to the side. The output contains a new Git commit and the
// coordinator metadata to attach to a child of this exact native revision.
export function prepareCapturedSource({projectDirectory,projectId,revisionId,branch,repository,sourceCommit,output,roomScopes}) {
  if (!projectId || !(revisionId||branch) || (revisionId&&branch) || !sourceOid(sourceCommit)) throw Error('Provide a project ID, one branch or revision, and the exact source commit.');
  const target=resolve(output);
  if (existsSync(target)) throw Error('Choose a new output directory.');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const temp=mkdtempSync(join(dirname(target),'.capture-source-'));
  let db;
  try {
    db=new DatabaseSync(join(projectDirectory,'project.sqlite'),{readOnly:true});
    const head=revisionId??db.prepare('SELECT head FROM project_branches WHERE project=? AND name=?').get(projectId,branch)?.head;
    const revision=db.prepare('SELECT document FROM project_revisions WHERE project=? AND id=?').get(projectId,head??'');
    if (!revision) throw Error('The specified project revision is unavailable.');
    const {components,completeness,createdAt}=JSON.parse(revision.document);
    if (completeness!=='complete' || !components?.model) throw Error('This historical revision has no complete native model. Retain its source pointer and frozen history.');
    const component=kind=>components[kind] && JSON.parse(db.prepare('SELECT content FROM project_components WHERE project=? AND id=? AND kind=?').get(projectId,components[kind],kind).content);
    const model=component('model'),catalog=component('catalog'),provenance=component('importProvenance');
    const parts=[],files=new Map(),verified=new Set();
    function bind(kind,row,group) {
      const sha=/^(?:sha256:)?([a-f0-9]{64})$/.exec(kind==='mesh'?row.assetRevision:row.sha256)?.[1];
      if (!sha) throw Error('Missing captured geometry for '+row.id);
      if (!verified.has(sha)) {
        const bytes=readFileSync(join(projectDirectory,'blobs',sha));
        if (digest(bytes)!==sha || !JSON.parse(bytes)?.object) throw Error('Invalid captured geometry for '+row.id);
        verified.add(sha);
      }
      const path=[workspaceRoot,group,partName(row.id)+'.mjs'].join('/');
      const binding={kind,id:row.id,baselineSha256:sha,path};
      const code=[
        '// Captured '+kind+' '+JSON.stringify(row.id)+'. Coordinates and geometry are in Three.js metres (Y up).',
        '// Edit the supplied Three.js document, or return a new THREE.Group containing your geometry.',
        'export function editRetainedPart({ THREE, document }) {',
        '  return document;', '}','',
      ].join('\n');
      files.set(path,code);parts.push(binding);
    }
    for (const mesh of model.meshes??[]) bind('mesh',mesh,mesh.roomId?'rooms/'+partName(mesh.roomId):'levels/'+partName(mesh.levelId));
    for (const asset of catalog?.assets??[]) bind('asset',asset,'catalog');
    if (!parts.length) throw Error('This revision contains no retained geometry.');
    const repo=join(temp,'source.git'), env={PATH:process.env.PATH,LC_ALL:'C',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
      GIT_AUTHOR_NAME:'Turnkey',GIT_COMMITTER_NAME:'Turnkey',GIT_AUTHOR_EMAIL:'source@turnkey.invalid',GIT_COMMITTER_EMAIL:'source@turnkey.invalid',
      GIT_AUTHOR_DATE:createdAt,GIT_COMMITTER_DATE:createdAt};
    const run=(args,input,extra={})=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{env:{...env,...extra},input,encoding:'utf8',stdio:['pipe','pipe','pipe'],maxBuffer:16*1024*1024}).trim();
    run(['init','--bare',repo]);const git=(args,input,extra)=>run(['--git-dir',repo,...args],input,extra);
    git(['fetch','--no-tags',resolve(repository),sourceCommit]);
    if (git(['ls-tree',sourceCommit,'--',workspaceRoot])) throw Error('The source seed already contains '+workspaceRoot+'. Choose its pre-migration source commit.');
    const index={GIT_INDEX_FILE:join(temp,'index')};
    git(['read-tree',sourceCommit],undefined,index);
    const entries=[];
    for (const [path,body] of files) entries.push('100644 '+git(['hash-object','-w','--stdin'],body)+'\t'+path+'\0');
    git(['update-index','-z','--index-info'],entries.join(''),index);
    const tree=git(['write-tree'],undefined,index);
    const baselineCommit=git(['commit-tree',tree,'-p',sourceCommit,'-m','Prepare editable Three.js entries for '+head]);
    git(['update-ref','refs/heads/workspace',baselineCommit]);git(['symbolic-ref','HEAD','refs/heads/workspace']);
    const binding={version:1,baselineCommit,workspaceRoot,parts};
    if(roomScopes) {
      const capture=JSON.parse(readFileSync(roomScopes,'utf8'));
      if(!sourceOid(capture.sourceRevision) || ![sourceCommit,provenance?.sourceRevision].includes(capture.sourceRevision)) throw Error('Room scopes must identify the original project source revision.');
      const rooms=new Map(model.rooms.map(row=>[row.id,row])),meshes=new Map(model.meshes.map(row=>[row.id,row]));
      if(!capture.rooms || Array.isArray(capture.rooms) || typeof capture.rooms!=='object') throw Error('Expected room scopes keyed by room ID.');
      for(const [id,scope] of Object.entries(capture.rooms)) {
        if(!rooms.has(id)) throw Error('Unknown scoped room '+id);
        const options=scope.viewOptions??{};
        if([options.contentOnly,options.mixedSamples].some(value=>value!==undefined && typeof value!=='boolean') ||
            (options.sampleRoomIds!==undefined && (!Array.isArray(options.sampleRoomIds) || options.sampleRoomIds.some(r=>rooms.get(r)?.levelId!==rooms.get(id).levelId)))) throw Error('Invalid standalone room presentation options for '+id);
        for(const [meshId,baselineSha256] of Object.entries(scope.omittedMeshes??{})) {
          const mesh=meshes.get(meshId);
          if(!mesh || mesh.levelId!==rooms.get(id).levelId || mesh.assetRevision.replace(/^sha256:/,'')!==baselineSha256) throw Error('Invalid omitted standalone mesh '+meshId+' for '+id);
        }
        for(const [key,values] of Object.entries(scope.selectors??{})) {
          if(!['roomId','featureId','itemId','wallId','openingId'].includes(key) || !Array.isArray(values) || !values.every(value=>typeof value==='string' && value.length)) throw Error('Invalid room scope selector '+key);
        }
        for(const [group,surfaces] of [['walls',scope.walls],['rooms',scope.floors],[undefined,scope.parts]]) {
          for(const [meshId,surface] of Object.entries(surfaces??{})) {
            const mesh=meshes.get(meshId);
            if(!mesh || mesh.replaces?.group!==group || mesh.levelId!==rooms.get(id).levelId || (mesh.roomId && mesh.roomId!==id && !(group==='rooms' && options.sampleRoomIds?.includes(mesh.roomId))) ||
                mesh.assetRevision.replace(/^sha256:/,'')!==surface.baselineSha256 || !/^[a-f0-9]{64}$/.test(surface.sha256)) throw Error('Invalid scoped surface '+meshId+' for '+id);
            const bytes=readFileSync(join(projectDirectory,'blobs',surface.sha256));
            if(digest(bytes)!==surface.sha256 || !JSON.parse(bytes)?.object) throw Error('Invalid scoped surface bytes for '+meshId);
          }
        }
      }
      binding.roomScopes=capture.rooms;
    }
    const result={projectId,revisionId:head,originalSourceRevision:provenance?.sourceRevision??null,sourceCommit,baselineCommit,
      meshes:model.meshes?.length??0,assets:catalog?.assets?.length??0,repository:join(target,'source.git'),bindings:join(target,'source-bindings.json')};
    writeFileSync(join(temp,'source-bindings.json'),JSON.stringify(binding,null,2)+'\n',{mode:0o600});
    writeFileSync(join(temp,'migration.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600});rmSync(index.GIT_INDEX_FILE);
    renameSync(temp,target);return result;
  } finally {db?.close();rmSync(temp,{recursive:true,force:true});}
}

export function prepareSourceCommand(args) {
  const {values:v}=parseArgs({args,options:Object.fromEntries(['project','project-id','revision','branch','repository','source-commit','output','room-scopes'].map(k=>[k,{type:'string'}]))});
  if (!v.project || !v.repository || !v.output) throw Error('Usage: turnkey prepare-source --project DIR --project-id ID (--branch NAME | --revision ID) --repository LOCAL_GIT --source-commit SHA --output NEW_DIR');
  return prepareCapturedSource({projectDirectory:resolve(v.project),projectId:v['project-id'],revisionId:v.revision,branch:v.branch,
    repository:v.repository,sourceCommit:v['source-commit'],output:v.output,roomScopes:v['room-scopes']});
}
