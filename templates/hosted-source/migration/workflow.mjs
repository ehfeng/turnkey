// Operator-only migration Worker. Its default handler exposes no HTTP routes.
// The project and transfer buckets must be different private bindings.
import {DurableObject,WorkflowEntrypoint} from 'cloudflare:workers';
import {createProjectCoordinator} from 'turnkey/project-coordinator';
import {sourceHostFromBindings} from 'turnkey/source-cloudflare';
import tables from './tables.json';
import {exerciseSource} from './exercise.mjs';
const bytes=new TextEncoder();
const sha=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
const assert=(value,message)=>{if(!value)throw Error(message);};
async function input(env,hash) {
  assert(/^[0-9a-f]{64}$/.test(hash),'Invalid transfer digest.');
  const item=await env.MIGRATION_TRANSFER.get('input/'+hash);
  assert(item,'Missing transfer content.');
  const data=await item.arrayBuffer();
  assert(await sha(data)===hash,'Transfer digest mismatch.');
  return data;
}
async function manifest(env) {
  const value=JSON.parse(new TextDecoder().decode(await input(env,env.MIGRATION_SHA256)));
  assert(value.version===1 && value.project===env.SOURCE_PROJECT_ID,'Transfer project mismatch.');
  assert(Object.keys(value.tables).length===Object.keys(tables).length && Object.keys(value.tables).every(k=>Object.hasOwn(tables,k)),'Unexpected transfer schema.');
  return value;
}
const configuredSecret=env=>typeof env.MIGRATION_MEMBERSHIP==='string' && env.MIGRATION_MEMBERSHIP.length>=32;
const Project=createProjectCoordinator({createSourceAuthoring:sourceHostFromBindings,authorize(request,{env,projectId}) {
  return configuredSecret(env) && projectId===env.SOURCE_PROJECT_ID &&
    request.headers.get('Authorization')==='Bearer '+env.MIGRATION_MEMBERSHIP ? {actor:{id:'staging-verifier',issuer:'operator-rehearsal'}}:null;
}});
const archived={
  project_legacy_links:'CREATE TABLE IF NOT EXISTS project_legacy_links(project TEXT NOT NULL,legacy_id TEXT NOT NULL,revision_id TEXT NOT NULL,PRIMARY KEY(project,legacy_id))',
  project_source_entries:'CREATE TABLE IF NOT EXISTS project_source_entries(project TEXT NOT NULL,tree TEXT NOT NULL,name TEXT NOT NULL,object_id TEXT NOT NULL,mode TEXT NOT NULL,sha256 TEXT,PRIMARY KEY(project,tree,name))'
};

export class StagingProject extends DurableObject {
  constructor(ctx,env){
    super(ctx,env);
    this.project=new Project(ctx,env);
    this.sql=ctx.storage.sql;
    this.project.open(env.SOURCE_PROJECT_ID);
    for(const ddl of Object.values(archived)) this.sql.exec(ddl);
    this.sql.exec('CREATE TABLE IF NOT EXISTS staging_migration(id TEXT PRIMARY KEY,ready INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS staging_chunks(name TEXT,part INTEGER,sha TEXT,PRIMARY KEY(name,part))');
  }
  async fetch(request) {
    if(![...this.sql.exec('SELECT 1 FROM staging_migration WHERE id=? AND ready=1',this.env.MIGRATION_SHA256)].length)
      return new Response(null,{status:503});
    return this.project.fetch(request);
  }
  startImport(){
    const records=[...this.sql.exec('SELECT id FROM staging_migration')];
    if(records.length) {assert(records[0].id===this.env.MIGRATION_SHA256,'Use a fresh coordinator for a different snapshot.');return;}
    assert(![...this.sql.exec('SELECT 1 FROM project_revisions LIMIT 1')].length,'Refusing to import into a populated project.');
    this.sql.exec('INSERT INTO staging_migration VALUES(?,0)',this.env.MIGRATION_SHA256);
  }
  async table(name,start,count,phase) {
    this.startImport();
    assert(Object.hasOwn(tables,name)&&Number.isSafeInteger(start)&&start>=0&&Number.isSafeInteger(count)&&count>0&&count<=8,'Invalid migration page.');
    const m=await manifest(this.env), chunks=m.tables[name],columns=tables[name],projectIndex=columns.indexOf('project');
    const keyColumns=[...this.sql.exec('PRAGMA table_info('+name+')')].filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
    const sql='SELECT '+columns.join(',')+' FROM '+name+' WHERE project=? ORDER BY '+keyColumns.join(',')+' LIMIT ? OFFSET ?';
    for(let i=start;i<Math.min(start+count,chunks.length);i++) {
      const c=chunks[i];
      const saved=[...this.sql.exec('SELECT sha FROM staging_chunks WHERE name=? AND part=?',name,i)][0];
      if(phase==='import') {
        if(saved){assert(saved.sha===c.sha256,'Stored import page differs.');continue;}
        const rows=JSON.parse(new TextDecoder().decode(await input(this.env,c.sha256)));
        assert(rows.length===c.count && rows.every(row=>row.length===columns.length && row[projectIndex]===m.project),'Invalid project rows.');
        this.ctx.storage.transactionSync(()=>{
          if([...this.sql.exec('SELECT 1 FROM staging_chunks WHERE name=? AND part=?',name,i)].length)return;
          const insert='INSERT INTO '+name+'('+columns.join(',')+') VALUES('+columns.map(()=>'?').join(',')+')';
          for(const row of rows)this.sql.exec(insert,...row);
          this.sql.exec('INSERT INTO staging_chunks VALUES(?,?,?)',name,i,c.sha256);
        });
      } else {
        assert(phase==='export' && saved?.sha===c.sha256,'Page never imported.');
        const offset=chunks.slice(0,i).reduce((n,row)=>n+row.count,0);
        const rows=[...this.sql.exec(sql,m.project,c.count,offset)].map(row=>columns.map(k=>row[k]));
        const data=bytes.encode(JSON.stringify(rows));
        assert(await sha(data)===c.sha256,'Hosted table differs at '+name+'/'+i);
        await this.env.MIGRATION_TRANSFER.put('exports/'+this.env.MIGRATION_SHA256+'/'+name+'/'+i+'.json',data,{sha256:c.sha256});
      }
    }
  }
  async activate(){
    const m=await manifest(this.env);
    for(const [name,chunks] of Object.entries(m.tables)){
      const expected=chunks.reduce((n,c)=>n+c.count,0);
      const count=[...this.sql.exec('SELECT COUNT(*) AS n FROM '+name+' WHERE project=?',m.project)][0].n;
      assert(count===expected,'Unexpected hosted row count for '+name);
    }
    this.sql.exec('UPDATE staging_migration SET ready=1 WHERE id=?',this.env.MIGRATION_SHA256);
  }
}
async function stagePack(env,m,i) {
  const pack=m.packs[i],data=new Uint8Array(await input(env,pack.sha256));
  const prefixes=['projects/'+encodeURIComponent(m.project)+'/blobs/','turnkey-source/'+encodeURIComponent(m.project)+'/files/','turnkey-source/'+encodeURIComponent(m.project)+'/manifests/'];
  let end=0;
  for(const [key,hash,offset,size] of pack.files) {
    assert(prefixes.some(prefix=>key.startsWith(prefix)&&/^[0-9a-f]{64}$/.test(key.slice(prefix.length))) &&
      /^[0-9a-f]{64}$/.test(hash)&&offset===end&&Number.isSafeInteger(size)&&size>=0&&offset+size<=data.length,'Invalid packed object.');
    end=offset+size;
  }
  assert(end===data.length,'Invalid pack range.');
  for(let n=0;n<pack.files.length;n+=6) await Promise.all(pack.files.slice(n,n+6).map(([key,hash,offset,size])=>
    env.PROJECT_ASSETS.put(key,data.subarray(offset,offset+size),{sha256:hash})));
}
async function verifyApi(env,m,stub) {
  assert(configuredSecret(env),'Configure a synthetic project membership first.');
  const base='https://staged-project.invalid/api/projects/'+encodeURIComponent(m.project);
  const headers={'Content-Type':'application/json','Authorization':'Bearer '+env.MIGRATION_MEMBERSHIP};
  const call=async(name,args)=>{
    const r=await stub.fetch(new Request(base+'/tools/'+name,{method:'POST',headers,body:JSON.stringify(args)}));
    const v=await r.json();
    if(!r.ok)throw Error('Project '+name+' failed ('+r.status+'): '+JSON.stringify(v).slice(0,300));
    return v;
  };
  const denied=await stub.fetch(new Request(base+'/branches'));
  assert(denied.status===401||denied.status===403,'Project allowed unsigned access.');
  const response=await stub.fetch(new Request(base+'/branches',{headers}));
  assert(response.ok,'Authenticated branch route unavailable.');
  const branches=await response.json();const listed=branches.branches??branches;
  assert(listed.length===Object.keys(m.heads).length && listed.every(b=>m.heads[b.name]===b.headRevisionId),'Branch heads differ.');
  const selected=JSON.parse(env.MIGRATION_VERIFY_BRANCHES),result=[],links=[];
  for(const branch of selected) {
    const head=m.heads[branch],rec=await call('get_project_revision',{revisionId:head});
    const state=rec.state??rec.revision?.state;
    const source=state.source;
    assert(source?.repositoryId===env.SOURCE_REPOSITORY_ID && m.outputs.includes(source.build.outputId),'Invalid accepted source pin.');
    const opened=await call('open_working_copy',{branch,fromRevisionId:head,operationId:'migration-verify-'+head});
    const entry=state.importProvenance.sourceBindings.parts[0].path;
    const file=await call('read_working_file',{workingCopyId:opened.workingCopyId,draftVersion:0,path:entry,maxLines:2});
    assert(file.sourceCommit===source.commit && typeof file.text==='string'&&file.text.length>0,'Private Artifacts read failed.');
    const route=new URL(source.build.viewerUrl,base);
    const redirect=await stub.fetch(new Request(route,{headers,redirect:'manual'}));
    assert(redirect.status===302,'Missing accepted preview redirect.');
    const link=redirect.headers.get('Location');
    assert(new URL(link).origin===env.SOURCE_PREVIEW_ORIGIN,'Unexpected preview origin.');
    result.push({branch,head,commit:source.commit,outputId:source.build.outputId,boundParts:state.importProvenance.sourceBindings.parts.length});
    links.push({outputId:source.build.outputId,url:link});
  }
  await env.MIGRATION_TRANSFER.put('exports/'+env.MIGRATION_SHA256+'/preview-links.json',JSON.stringify(links));
  return {durableObjectId:stub.id.toString(),branches:listed.length,sourceHeads:result,unsignedProjectDenied:true};
}

export class MigrationRehearsal extends WorkflowEntrypoint {
  async run(event,step) {
    const env=this.env,m=await manifest(env);
    const cfg={retries:{limit:1,delay:'2 seconds'},timeout:'15 minutes'};
    const stub=env.PROJECTS.get(env.PROJECTS.idFromName(m.project));
    if(event.payload.action==='exercise') return step.do('exercise private project MCP',cfg,()=>exerciseSource(env,stub,m));
    if(event.payload.action==='verify') return step.do('verify project API',cfg,()=>verifyApi(env,m,stub));
    assert(event.payload.action==='import','Unknown operation.');
    await step.do('claim fresh coordinator',cfg,async()=>{
      if(m.reuseManifest){
        const sealed=await env.PROJECT_ASSETS.get('staging-migrations/'+m.reuseManifest.sha256+'.json');
        if(!sealed || (await sealed.json()).project!==m.project) throw Error('The baseline transfer is not sealed in this asset bucket.');
      }
      await stub.startImport();
    });
    for(let i=0;i<m.packs.length;i+=3) await Promise.all(m.packs.slice(i,i+3).map((_,j)=>
      step.do('retain content pack '+(i+j),cfg,async()=>{await stagePack(env,m,i+j);})));
    for(const phase of ['import','export']) for(const [name,chunks] of Object.entries(m.tables))
      for(let i=0;i<chunks.length;i+=8) await step.do(phase+' '+name+' '+i,cfg,async()=>{await stub.table(name,i,8,phase);});
    await step.do('publish verified coordinator',cfg,async()=>{
      await stub.activate();
      await env.PROJECT_ASSETS.put('staging-migrations/'+env.MIGRATION_SHA256+'.json',JSON.stringify({project:m.project}));
    });
    return step.do('verify project API',cfg,()=>verifyApi(env,m,stub));
  }
}
export default {fetch(){return new Response(null,{status:404});}};
