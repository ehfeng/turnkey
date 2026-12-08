import {createProjectCoordinator} from './project-coordinator.mjs';
import {retainProjectInventory} from './project-inventory.mjs';
import {productionLayout} from './project-review-layout.mjs';

const missing=()=>new Response(null,{status:404});
const hashPattern=/^[a-f0-9]{64}$/;
function allowedRead(path) {
  return ['session','branches','branch-tree','history','diff','checkpoints','boards','board-snapshot'].includes(path) ||
    /^(?:revisions\/[^/?#]+(?:\/neighbors)?|branches\/[^/?#]+\/(?:snapshot|changes)|checkpoints\/[^/?#]+|rooms\/[^/?#]+\/(?:context|preview)|blobs\/[a-f0-9]{64}|viewers\/[a-f0-9]{64}\/[a-zA-Z0-9._/-]+|assets\/[a-zA-Z0-9_-]+)$/.test(path);
}
function publicBranches(env) {
  if (env.PUBLIC_BRANCHES===undefined) return [];
  const rows=typeof env.PUBLIC_BRANCHES==='string'?JSON.parse(env.PUBLIC_BRANCHES):env.PUBLIC_BRANCHES;
  if (!Array.isArray(rows) || rows.some(name=>typeof name!=='string' || !name)) throw Error('Invalid published branch list.');
  return rows;
}

// Membership-based browser access is established by the app Worker before it
// invokes these private RPC methods. HTTP requests still use normal membership
// authorization. A request header or URL cannot grant internal read authority.
export function createProjectAppCoordinator(DurableObject, options) {
  const grants = new WeakMap();
  const Project=createProjectCoordinator({...options,authorize(request,context){
    const grant=grants.get(request);
    if(grant) return context.projectId===grant.projectId && (context.action==='read' || grant.canWrite)?{actor:grant.actor}:null;
    return options.authorize(request,context);
  }});
  const visibleSql=`WITH RECURSIVE visible(id) AS (
    SELECT head FROM project_branches WHERE project=? AND name IN (SELECT value FROM json_each(?))
    UNION SELECT parent.value FROM visible JOIN project_revisions r ON r.project=? AND r.id=visible.id
    JOIN json_each(r.document, '$.parentRevisionIds') parent)`;
  return class ProjectAppCoordinator extends DurableObject {
    #project;
    #sql;
    #env;
    constructor(ctx,env) {
      super(ctx,env);
      this.#project=new Project(ctx,env);
      this.#sql=ctx.storage.sql;
      this.#env=env;
    }
    #runtime(){return this.#project.open(this.#env.SOURCE_PROJECT_ID);}
    fetch(request) {return this.#project.fetch(request);}
    alarm() {return this.#project.alarm();}
    browserSelection({branch='main',revision,checkpoint},publicOnly=true) {
      const projectId=this.#env.SOURCE_PROJECT_ID, runtime=this.#runtime();
      if (!runtime) return null;
      const published=publicBranches(this.#env);
      if (publicOnly && !published.includes(branch)) return null;
      const {store}=runtime;
      try {
        const id=revision || (checkpoint?store.getCheckpoint(checkpoint).revisionId:store.listBranches().find(r=>r.name===branch)?.headRevisionId);
        if(!id)return null;
        if(publicOnly && (revision || checkpoint) && ![...this.#sql.exec(visibleSql+' SELECT 1 FROM visible WHERE id=? LIMIT 1',
          projectId,JSON.stringify(published),projectId,id)].length) return null;
        const {state}=store.getRevision(id);
        return {revisionId:id,branch,outputId:state.source?.build?.outputId || null,geometry:state.design?.geometryRevision || null,
          rooms:(state.model?.rooms || []).map(({id,name})=>({id,name}))};
      }catch(error){if(error.status===404)return null;throw error;}
    }
    publicBrowserOutput(output) {
      if(!hashPattern.test(output) || !this.#runtime())return false;
      const id=this.#env.SOURCE_PROJECT_ID;
      return Boolean([...this.#sql.exec(visibleSql+` SELECT 1 FROM visible
        JOIN project_revisions r ON r.project=? AND r.id=visible.id
        JOIN project_components s ON s.project=? AND s.id=json_extract(r.document,'$.components.source')
        WHERE json_extract(s.content,'$.build.outputId')=? LIMIT 1`,id,JSON.stringify(publicBranches(this.#env)),id,id,id,output)].length);
    }
    #path(value) {
      if(typeof value!=='string'||value.length>8192||!value.startsWith('/api/projects/'))return null;
      const url=new URL(value,'https://project.invalid');
      const base='/api/projects/'+encodeURIComponent(this.#env.SOURCE_PROJECT_ID)+'/';
      return url.origin==='https://project.invalid' && url.pathname.startsWith(base)?{url,path:url.pathname.slice(base.length)}:null;
    }
    #read(url,actorId) {
      const request=new Request(url,{redirect:'manual'});
      grants.set(request,{projectId:this.#env.SOURCE_PROJECT_ID,actor:{id:actorId},canWrite:false});
      return this.#project.fetch(request);
    }
    productionBrowserRead(value) {
      const target=this.#path(value);
      return target && allowedRead(target.path)?this.#read(target.url,'project-browser-reader'):missing();
    }
    productionBrowserPreview(value,subject) {
      const target=this.#path(value);
      return target && typeof subject==='string' && subject.length && /^source-previews\/[a-f0-9]{64}\/index\.html$/.test(target.path)
        ? this.#read(target.url,subject):missing();
    }
    retainProjectInventory(input) {
      const runtime=this.#runtime();
      if (!runtime) throw Error('Project unavailable.');
      return retainProjectInventory(runtime.retained,input);
    }
    productionLayout(subject,action,input) {
      const runtime=this.#runtime();
      return runtime?productionLayout(runtime,subject,action,input):{status:404,value:{error:'Project unavailable.'}};
    }
  };
}
