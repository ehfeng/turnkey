import {createProjectCoordinator} from './project-coordinator.mjs';
import {retainProjectInventory} from './project-inventory.mjs';
import {validSlug} from '../shared/project-slug.mjs';
import {nativeRenderer} from './project-native-preview.mjs';
import {productionLayout} from './project-review-layout.mjs';
import {designOwner, designRequestTool} from './design-request-tools.mjs';
import {projectError,validateToolArguments} from './project-api.mjs';

const missing=()=>new Response(null,{status:404});
const hashPattern=/^[a-f0-9]{64}$/;
function allowedRead(path) {
  return ['session','branches','branch-tree','history','diff','checkpoints','boards','board-snapshot'].includes(path) ||
    /^(?:revisions\/[^/?#]+(?:\/neighbors)?|branches\/[^/?#]+\/(?:snapshot|changes)|checkpoints\/[^/?#]+|rooms\/[^/?#]+\/(?:context|preview)|blobs\/[a-f0-9]{64}|viewers\/[a-f0-9]{64}\/[a-zA-Z0-9._/-]+|assets\/[a-zA-Z0-9_-]+)$/.test(path);
}
function publicBranches(value=[]) {
  const rows=typeof value==='string'?JSON.parse(value):value;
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
    if (grant) {
      if (context.projectId !== grant.projectId) return null;
      if (context.action === 'write' && !grant.canWrite)
        throw Object.assign(Error('Grant Turnkey write access to edit this home.'), {status:403, code:'insufficient_scope'});
      return {actor:grant.actor};
    }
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
    #home;
    constructor(ctx,env) {
      super(ctx,env);
      this.#project=new Project(ctx,env);
      this.#sql=ctx.storage.sql;
      this.#env=env;
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS project_registration(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),document TEXT NOT NULL)`);
      const row=[...this.#sql.exec('SELECT document FROM project_registration')][0];
      if (row) this.#home=JSON.parse(row.document);
    }
    // Only private directory RPCs provision a home. Its name must match the
    // actual Durable Object ID, including after an isolate restart.
    provisionProject({id,slug,publicBranches:branches=[]}) {
      if (typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
          typeof slug!=='string' || !validSlug(slug) ||
          !this.#env.PROJECTS.idFromName(id).equals(this.#project.ctx.id)) throw Error('Invalid project registration.');
      const home={id,slug,publicBranches:publicBranches(branches)};
      const document=JSON.stringify(home);
      if (this.#home && JSON.stringify(this.#home)!==document) throw Error('Project registration already exists.');
      if (!this.#home) {
        this.#sql.exec('INSERT INTO project_registration VALUES(1,?)',document);
        this.#home=home;
        // Registration can follow a read through the original fixed adapter.
        this.#project=new Project(this.#project.ctx,this.#env);
      }
      return {id};
    }
    #id() {return this.#home?.id ?? this.#env.SOURCE_PROJECT_ID;}
    #published() {return this.#home?.publicBranches ?? publicBranches(this.#env.PUBLIC_BRANCHES);}
    #runtime() {
      const id=this.#id();
      return id ? this.#project.open(id,this.#home) : null;
    }
    fetch(request) {return this.#runtime()?this.#project.fetch(request):missing();}
    alarm() {if (this.#runtime()) return this.#project.alarm();}
    firstModelStatus(revisionId) {
      return this.#runtime()?.previews?.status(revisionId) ?? {state:'unavailable'};
    }
    retryFirstModel(revisionId) {
      return this.#runtime()?.previews?.retry(revisionId) ?? {state:'unavailable'};
    }
    browserSelection({branch,revision,checkpoint},publicOnly=true) {
      const projectId=this.#id(), runtime=this.#runtime();
      if (!runtime) return null;
      const published=this.#published();
      // Review files have a pinned revision but no branch selector. Its
      // ancestry below determines whether a published branch grants access.
      if (publicOnly && revision && branch == null) branch=published[0];
      branch??=(this.#home && runtime.store.defaultBranch()) || 'main';
      if (publicOnly && !published.includes(branch)) return null;
      const {store}=runtime;
      try {
        const id=revision || (checkpoint?store.getCheckpoint(checkpoint).revisionId:store.listBranches().find(r=>r.name===branch)?.headRevisionId);
        if(!id)return null;
        if(publicOnly && (revision || checkpoint) && ![...this.#sql.exec(visibleSql+' SELECT 1 FROM visible WHERE id=? LIMIT 1',
          projectId,JSON.stringify(published),projectId,id)].length) return null;
        const {state}=store.getRevision(id);
        const native=state.viewer?.renderer===nativeRenderer;
        const outputId=native ? runtime.previews?.output(id) : state.source?.build?.outputId;
        return {revisionId:id,branch,outputId:outputId || null,...(native?{native:true}:{}),geometry:state.design?.geometryRevision || null,
          rooms:(state.model?.rooms || []).map(({id,name})=>({id,name}))};
      }catch(error){if(error.status===404)return null;throw error;}
    }
    publicBrowserOutput(output) {
      if(!hashPattern.test(output) || !this.#runtime())return false;
      const id=this.#id(),published=JSON.stringify(this.#published());
      if (this.#home && [...this.#sql.exec(visibleSql+` SELECT 1 FROM visible
          JOIN project_native_previews n ON n.project=? AND n.revision=visible.id WHERE n.output=? LIMIT 1`,
          id,published,id,id,output)].length) return true;
      return Boolean([...this.#sql.exec(visibleSql+` SELECT 1 FROM visible
        JOIN project_revisions r ON r.project=? AND r.id=visible.id
        JOIN project_components s ON s.project=? AND s.id=json_extract(r.document,'$.components.source')
        WHERE json_extract(s.content,'$.build.outputId')=? LIMIT 1`,id,published,id,id,id,output)].length);
    }
    #path(value) {
      if(typeof value!=='string'||value.length>8192||!value.startsWith('/api/projects/'))return null;
      const url=new URL(value,'https://project.invalid');
      const base='/api/projects/'+encodeURIComponent(this.#id())+'/';
      return url.origin==='https://project.invalid' && url.pathname.startsWith(base)?{url,path:url.pathname.slice(base.length)}:null;
    }
    #read(url,actorId) {
      if (!this.#runtime()) return missing();
      const request=new Request(url,{redirect:'manual'});
      grants.set(request,{projectId:this.#id(),actor:{id:actorId},canWrite:false});
      return this.#project.fetch(request);
    }
    // Private RPC from the app after account authorization. Only the exact
    // project MCP handler receives this request-bound grant, never other HTTP routes.
    productionMcp(request, {actorId, canWrite}) {
      const projectId = this.#id();
      const url = new URL(request.url);
      if (!projectId || typeof actorId !== 'string' || !actorId || typeof canWrite !== 'boolean' ||
          request.method !== 'POST' || request.headers.has('Upgrade') ||
          url.pathname !== '/api/projects/'+encodeURIComponent(projectId)+'/mcp' ||
          (this.#env.IDENTITY_ORIGIN && url.origin !== this.#env.IDENTITY_ORIGIN)) return missing();
      grants.set(request, {projectId, actor:{id:actorId}, canWrite});
      return this.fetch(request);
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
    // Private binding for the account connector and browser. A fork grants
    // access to its own public copy only, never a normal project API grant.
    productionDesignRequest(name,input,identity) {
      return productionDesignRequest(this.#runtime(),this.#env,name,input,identity);
    }
    productionDesignEvent(input) {
      return productionDesignEvent(this.#runtime(),input);
    }
  };
}

// A stream is returned as a Response so cancellation and backpressure cross
// the Worker binding. Only account grants may use this private relay.
export async function productionDesignEvent(runtime,input) {
  if (!runtime?.events || input?.identity?.account!==true ||
      input.params?.arguments?.projectId!==runtime.store.projectId)
    return {error:{code:-32024,message:'Design request events are unavailable.'}};
  try {
    return await runtime.events.invoke(input);
  } catch (error) {
    if (!error.rpcCode) throw error;
    return {error:{code:error.rpcCode,message:error.message,data:error.data}};
  }
}

// Existing hosts that wrap a ProjectCoordinator can forward the same private
// binding without changing their stored project or browser authorization.
export async function productionDesignRequest(runtime,env,name,input,{subject,member}) {
  const descriptor=designRequestTool(name);
  if (!runtime?.designRequests || !descriptor || input?.projectId!==runtime.store.projectId)
    return {status:404,error:{code:'unavailable',message:'Design requests are unavailable.'}};
  try {
    validateToolArguments(input,descriptor.inputSchema);
    const actor=typeof subject==='string' && subject ? {id:subject} : null;
    const {projectId,...args}=input;
    const owner=member===true && Boolean(actor) && actor.id===designOwner(env,projectId);
    const value=await runtime.designRequests.execute(name,args,{actor,owner});
    return {status:200,value,owner};
  } catch (error) {
    return projectError(error);
  }
}
