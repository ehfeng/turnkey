import {projectCalendar} from './renovation-calendar.mjs';
import {recheckBrowserMember} from './browser-membership.mjs';
import {isReviewerCopyId,isReviewerHomeId,isReviewerSubject} from '../shared/reviewer.mjs';
import {mallornHouseState} from './mallorn-house.mjs';
import {reviewerCopyLifetime} from './reviewer-copy-lifetime.mjs';
import {createProjectCoordinator} from './project-coordinator.mjs';
import {retainProjectInventory} from './project-inventory.mjs';
import {canEditProject} from '../shared/project-members.mjs';
import {validSlug} from '../shared/project-slug.mjs';
import {nativeRenderer} from './project-native-preview.mjs';
import {isLayoutSubject,layoutReply} from './project-review-layout.mjs';
import {designOwner, designRequestTool, designRequestAction} from './design-request-tools.mjs';
import {projectError,validateToolArguments} from './project-api.mjs';

const missing=()=>new Response(null,{status:404});
const hashPattern=/^[a-f0-9]{64}$/;

// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#bucket-method-definitions
async function listedKeys(bucket,prefix,limit=1000) {
  const {objects,truncated}=await bucket.list({prefix,limit});
  if (!Array.isArray(objects) || typeof truncated!=='boolean' || (!objects.length && truncated) ||
      objects.some(item=>typeof item?.key!=='string' || !item.key.startsWith(prefix)))
    throw Error('Invalid home object listing.');
  return objects.map(item=>item.key);
}

async function hasObject(bucket,key) {
  return (await listedKeys(bucket,key,1))[0]===key;
}

// Deletes are strongly consistent. Re-list from the start after each batch
// to verify removal and to resume safely after a partial cleanup.
async function purgePrefix(bucket,prefix) {
  let previous;
  for (;;) {
    const keys=await listedKeys(bucket,prefix);
    if (!keys.length) return;
    if (previous===keys[0]) throw Error('Home object cleanup incomplete.');
    previous=keys[0];
    await bucket.delete(keys);
  }
}

function allowedRead(path) {
  return ['session','branches','branch-tree','history','diff','checkpoints','decisions','proposals','boards','board-snapshot'].includes(path) ||
    /^(?:revisions\/[^/?#]+(?:\/neighbors)?|branches\/[^/?#]+\/(?:snapshot|changes)|(?:proposals|decisions|checkpoints)\/[^/?#]+|rooms\/[^/?#]+\/(?:context|preview)|blobs\/[a-f0-9]{64}|viewers\/[a-f0-9]{64}\/[a-zA-Z0-9._/-]+|assets\/[a-zA-Z0-9_-]+)$/.test(path);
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
        throw Object.assign(Error(grant.denied ?? 'Grant Turnkey write access to edit this home.'), {status:403, code:'insufficient_scope'});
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
    #copies;
    #pending=new Set();
    #mallorn;
    #purge;
    #storage;
    constructor(ctx,env) {
      super(ctx,env);
      this.#project=new Project(ctx,env);
      this.#sql=ctx.storage.sql;
      this.#env=env;
      this.#sql.exec(`CREATE TABLE IF NOT EXISTS project_registration(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),document TEXT NOT NULL)`);
      const row=[...this.#sql.exec('SELECT document FROM project_registration')][0];
      if (row) this.#home=JSON.parse(row.document);
      this.#copies=reviewerCopyLifetime(ctx,env,()=>Boolean(this.#home));
    }
    // Only private directory RPCs provision a home. Its name must match the
    // actual Durable Object ID, including after an isolate restart.
    provisionProject(project) {
      return this.#register(project);
    }
    #register({id,slug,publicBranches:branches=[]},mallorn) {
      if (typeof id!=='string' || isReviewerCopyId(id) || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
          typeof slug!=='string' || !validSlug(slug) ||
          !this.#env.PROJECTS.idFromName(id).equals(this.#project.ctx.id)) throw Error('Invalid project registration.');
      const home={id,slug,publicBranches:publicBranches(branches),...(mallorn && {mallorn})};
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
    // Only the directory supplies the verified owner and the deployment's
    // sample. Bind both owner and layout before the first storage write.
    async provisionMallornProject(project,{subject,layout='fireside',bundle}) {
      if (typeof subject!=='string' || !/^[\x21-\x7e]{1,255}$/.test(subject) || isReviewerSubject(subject) ||
          !['fireside','table-for-eight'].includes(layout) || publicBranches(project.publicBranches).length ||
          isReviewerHomeId(project.id) || project.id===this.#env.PROJECT_ID || project.id===this.#env.SOURCE_PROJECT_ID)
        throw Error('Invalid Mallorn House registration.');
      this.#register(project,{subject,layout});
      return this.#mallorn??=this.#track(this.#seedMallorn(bundle)).finally(()=>{this.#mallorn=undefined;});
    }
    async #seedMallorn(bundle) {
      const {subject,layout}=this.#home.mallorn;
      const {store,previews,retained,sourceAuthoring}=this.#runtime();
      if (!previews || sourceAuthoring) throw Error('A native home is required.');
      // The sample's Three.js UUIDs can change between deployments. Only
      // prepare the initial state for an empty home. The store checks the
      // stable request against its receipt or rejects unrelated history.
      const initial=previews.status().state==='empty' ? await mallornHouseState(bundle,retained,layout) : null;
      const {projectId,revisionId}=store.initializeProject({
        operationId:'mallorn-house',branch:'main',actor:{id:subject},layout,state:{},
      },draft=>Object.assign(draft,initial));
      return {projectId,revisionId};
    }
    // Only native registrations backed by this exact named object are
    // eligible. A source deployment may also own separate repositories.
    #canPurge(projectId) {
      const {ctx}=this.#project;
      const {PROJECTS,PROJECT_ID,SOURCE_PROJECT_ID,PROJECT_ASSETS,SOURCE_OUTPUTS}=this.#env;
      if (typeof projectId!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId) ||
          projectId!==this.#home?.id || projectId===PROJECT_ID || projectId===SOURCE_PROJECT_ID ||
          !PROJECTS.idFromName(projectId).equals(ctx.id) || options.bucket || options.namespace ||
          typeof ctx.storage.deleteAlarm!=='function' || typeof ctx.storage.transactionSync!=='function' ||
          ![PROJECT_ASSETS,SOURCE_OUTPUTS].every(bucket=>typeof bucket?.list==='function' &&
            typeof bucket.put==='function' && typeof bucket.delete==='function'))
        return false;
      // A shared backend can have a source factory for another project.
      const runtime=this.#runtime();
      return !runtime?.sourceAuthoring && !runtime?.workflows && this.#nativeTables()!==null;
    }
    #buckets(id) {
      const marker='turnkey-purge/'+id+'/';
      return [
        {bucket:this.#env.PROJECT_ASSETS,marker:marker+'assets',roots:['uploads','projects','turnkey-projects']},
        {bucket:this.#env.SOURCE_OUTPUTS,marker:marker+'outputs',roots:['turnkey-source']},
      ];
    }
    // A failed upload or preview can leave private bytes before any successful
    // object is registered. Pin each bucket before its first write. On a cold
    // start, never mint a replacement witness for a previously pinned bucket.
    #homeStorage(id) {
      if (this.#storage) return this.#storage;
      this.#sql.exec('CREATE TABLE IF NOT EXISTS project_storage_bindings(project TEXT NOT NULL,marker TEXT PRIMARY KEY,proof TEXT NOT NULL)');
      // Record pre-upgrade evidence before an upload sweep or preview retry
      // can replace it. Empty homes can retry even if the first marker failed.
      const prior=(table,column)=>[...this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name=?",table)].length &&
        [...this.#sql.exec('SELECT '+column+' AS value FROM '+table+' WHERE project=? LIMIT 1',id)][0]?.value;
      const initialProof=outputs=>{
        if (outputs) {
          const prefix='turnkey-source/'+id+'/';
          const preview=prior('project_native_previews','output');
          if (preview) return prefix+'manifests/'+preview;
          return prior('project_revisions','id') ? prefix+'files/' : '';
        }
        const blob=prior('project_retained_blobs','sha256');
        return blob ? 'projects/'+id+'/blobs/'+blob : prior('project_uploads','physical_key') || '';
      };
      const wrap=({bucket,marker,roots})=>{
        const [row]=this.#sql.exec('SELECT proof FROM project_storage_bindings WHERE project=? AND marker=?',id,marker);
        if (!row && (!bucket?.put || !bucket.list)) return bucket;
        const proof=row?.proof ?? initialProof(roots.includes('turnkey-source'));
        if (!row) this.#sql.exec('INSERT INTO project_storage_bindings VALUES(?,?,?)',id,marker,proof);
        let verified;
        const verify=async ()=>{
          if (!bucket?.list) throw Error('Home storage unavailable.');
          if (proof) {
            const found=proof.endsWith('/') ? (await listedKeys(bucket,proof,1)).length : await hasObject(bucket,proof);
            if (!found) throw Error('Home storage unavailable.');
          }
          if (proof!==marker) {
            await bucket.put(marker,'');
            if (!await hasObject(bucket,marker)) throw Error('Home storage unavailable.');
            this.#sql.exec('UPDATE project_storage_bindings SET proof=marker WHERE project=? AND marker=?',id,marker);
          }
        };
        const mutate=method=>async (...args)=>{
          verified??=verify().catch(error=>{verified=undefined;throw error;});
          await verified;
          return bucket[method](...args);
        };
        return {
          get:(...args)=>bucket.get(...args),list:(...args)=>bucket.list(...args),
          ...(bucket?.head && {head:(...args)=>bucket.head(...args)}),
          put:mutate('put'),delete:mutate('delete'),
        };
      };
      const [assets,outputs]=this.#buckets(id).map(wrap);
      return this.#storage={assets,outputs};
    }
    async #storageMatches(id) {
      if (this.#home.deleted || this.#home.stage==='cleared') return true;
      if (this.#home.stage==='purging') {
        for (const {bucket,marker} of this.#buckets(id)) if (!await hasObject(bucket,marker)) return false;
        return true;
      }
      // Older homes may have only registered objects. When an interrupted
      // legacy build has no manifest we cannot trust an empty output bucket.
      const bindings=[...this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name='project_storage_bindings'")].length
        ? [...this.#sql.exec('SELECT marker,proof FROM project_storage_bindings WHERE project=?',id)] : [];
      const buckets=this.#buckets(id);
      for (const {marker,proof} of bindings) {
        const target=buckets.find(item=>item.marker===marker);
        if (!target || proof.endsWith('/') || (proof && !await hasObject(target.bucket,proof))) return false;
      }
      // Check a registered object from each kind of storage before trusting an
      // empty listing. New and uninitialized homes can have no objects yet.
      const {PROJECT_ASSETS:assets,SOURCE_OUTPUTS:outputs}=this.#env;
      const first=query=>[...this.#sql.exec(query,id)][0];
      const upload=first("SELECT physical_key FROM project_uploads WHERE project=? AND status='ready' LIMIT 1");
      const blob=first('SELECT sha256 FROM project_retained_blobs WHERE project=? LIMIT 1');
      const preview=first('SELECT output FROM project_native_previews WHERE project=? LIMIT 1');
      if (!preview && !bindings.some(row=>row.marker===buckets[1].marker) &&
          first('SELECT 1 FROM project_revisions WHERE project=? LIMIT 1')) return false;
      return (!upload || await hasObject(assets,upload.physical_key)) &&
        (!blob || await hasObject(assets,'projects/'+id+'/blobs/'+blob.sha256)) &&
        (!preview || await hasObject(outputs,'turnkey-source/'+id+'/manifests/'+preview.output));
    }
    async homeDeletionSupported(projectId) {
      return this.#canPurge(projectId) && this.#storageMatches(projectId);
    }
    #nativeTables() {
      const tables=[...this.#sql.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name!='project_registration'
        AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__cf_*'`)];
      // Refuse an unknown backend, including a former source project.
      for (const {name} of tables) {
        if (!/^(?:(?:project|design)_[a-z_]+|mcp_event_webhooks)$/.test(name)) return null;
        if ([...this.#sql.exec('SELECT 1 FROM "'+name+'" WHERE project IS NOT ? LIMIT 1',this.#home.id)].length)
          return null;
      }
      return tables;
    }
    #track(task) {
      this.#pending.add(task);
      return task.finally(()=>this.#pending.delete(task));
    }
    // A Browser Run capture may finish after the owner deleted the home.
    // Admit its cache write through the same gate as all other output writes.
    async cacheHomeRender(projectId, path, bytes) {
      const prefix='turnkey-source/'+projectId+'/renders/v1/';
      if (this.#id()!==projectId || !this.#home || !path.startsWith(prefix) ||
          !/^[a-f0-9]{64}\/\d{1,3}-[\d.]+\.jpg$/.test(path.slice(prefix.length))) return false;
      await this.#track(this.#homeStorage(projectId).outputs.put(path,bytes,{httpMetadata:{contentType:'image/jpeg'}}));
      return true;
    }
    async purgeHome(projectId) {
      if (!this.#canPurge(projectId)) throw Error('Home deletion unavailable.');
      if (!this.#home.deleted) {
        this.#purge??=this.#purgeStorage(projectId).finally(()=>{this.#purge=undefined;});
        await this.#purge;
      }
      return {projectId,deleted:true};
    }
    #recordPurge(id,stage) {
      const home={id,deleting:true,stage};
      this.#sql.exec('UPDATE project_registration SET document=? WHERE singleton=1',JSON.stringify(home));
      this.#home=home;
    }
    async #purgeStorage(projectId) {
      // Close admission before yielding, even across restarts. Earlier writes
      // can start background renders, so drain requests first, then builds.
      if (!this.#home.stage) this.#recordPurge(projectId,'checking');
      await Promise.allSettled(this.#pending);
      await this.#project.runtime?.previews?.settle();
      await this.#project.arm;
      const {storage}=this.#project.ctx;
      if (!await this.#storageMatches(projectId)) throw Error('Home storage unavailable.');
      const buckets=this.#buckets(projectId);
      // Registered objects may be gone on retry. Keep a marker in each verified
      // bucket until all data prefixes have been drained, including on restart.
      if (this.#home.stage==='checking') {
        for (const {bucket,marker} of buckets) {
          await bucket.put(marker,'');
          if (!await hasObject(bucket,marker)) throw Error('Home storage unavailable.');
        }
        this.#recordPurge(projectId,'purging');
      }
      await storage.deleteAlarm();
      if (this.#home.stage==='purging') {
        for (const {bucket,roots} of buckets)
          for (const root of roots) await purgePrefix(bucket,root+'/'+projectId+'/');
        this.#recordPurge(projectId,'cleared');
      }
      if (this.#home.stage!=='cleared') throw Error('Unknown home purge stage.');
      for (const {bucket,marker} of buckets) {
        await bucket.delete(marker);
        if (await hasObject(bucket,marker)) throw Error('Home object cleanup incomplete.');
      }
      // Native projects keep all persistent coordinator data in SQLite.
      // Drop the tables and record the ID-only receipt in one transaction
      // so a lost reply never leaves a gap in which a retry could reprovision.
      // https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync
      const receipt={id:projectId,deleted:true};
      storage.transactionSync(()=>{
        const tables=this.#nativeTables();
        if (!tables) throw Error('Unknown home storage.');
        for (const {name} of tables) this.#sql.exec('DROP TABLE "'+name+'"');
        this.#sql.exec('UPDATE project_registration SET document=? WHERE singleton=1',JSON.stringify(receipt));
      });
      this.#project.runtime=undefined;
      this.#home=receipt;
    }
    #id() {
      if (this.#home?.deleting || this.#home?.deleted) return;
      return this.#home?.id ?? this.#env.SOURCE_PROJECT_ID;
    }
    #published() {return this.#home?.publicBranches ?? publicBranches(this.#env.PUBLIC_BRANCHES);}
    #runtime() {
      const id=this.#id();
      if (!id) return null;
      const storage=this.#home && !options.bucket ? this.#homeStorage(id) : undefined;
      return this.#project.open(id,this.#home,storage);
    }
    fetch(request) {return this.#runtime()?this.#track(this.#project.fetch(request)):missing();}
    alarm() {
      const cleanup = !this.#home && this.#copies.alarm();
      if (cleanup) return cleanup;
      if (this.#runtime()) return this.#track(this.#project.alarm());
    }
    reviewerCopyMcp(request, grant) {return this.#copies.serve(request,grant);}
    firstModelStatus(revisionId) {
      return this.#runtime()?.previews?.status(revisionId) ?? {state:'unavailable'};
    }
    retryFirstModel(revisionId) {
      const previews=this.#runtime()?.previews;
      return previews?this.#track(previews.retry(revisionId)):{state:'unavailable'};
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
        return {revisionId:id,branch,outputId:outputId || null,...(native?{native:true}:{}),
          ...(native && !publicOnly && this.#home?.mallorn && {nativeLayout:true}),geometry:state.design?.geometryRevision || null,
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
      return this.#track(this.#project.fetch(request));
    }
    // Private RPC from the app after account authorization. Only the exact
    // project MCP handler receives this request-bound grant, never other HTTP routes.
    productionMcp(request, {actorId, canWrite}) {
      const projectId = this.#id();
      const url = new URL(request.url);
      if (!projectId || typeof actorId !== 'string' || !actorId || typeof canWrite !== 'boolean' ||
          (isReviewerSubject(actorId) && canWrite) ||
          request.method !== 'POST' || request.headers.has('Upgrade') ||
          url.pathname !== '/api/projects/'+encodeURIComponent(projectId)+'/mcp' ||
          (this.#env.IDENTITY_ORIGIN && url.origin !== this.#env.IDENTITY_ORIGIN)) return missing();
      grants.set(request, {projectId, actor:{id:actorId}, canWrite});
      return this.fetch(request);
    }
    productionCalendar(action,credential) {
      const runtime=this.#runtime(), namespace=this.#env.HOME_DIRECTORY;
      if (!runtime || !namespace) return {status:404};
      const directory=namespace.get(namespace.idFromName(this.#env.HOME_OBJECT));
      return this.#track(projectCalendar({sql:this.#sql,store:runtime.store,directory},action,credential));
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
      return this.#track(retainProjectInventory(runtime.retained,input));
    }
    // Only this exact browser path can receive a schedule grant. Recheck the
    // current role here as the app and coordinator deploy independently.
    async productionRenovation(request,subject) {
      const projectId=this.#id(), url=new URL(request.url);
      if (!projectId || !isLayoutSubject(subject) || !['GET','POST'].includes(request.method) ||
          request.headers.has('Upgrade') || url.pathname!=='/api/projects/'+encodeURIComponent(projectId)+'/renovation' ||
          request.method==='POST' && request.headers.get('Origin')!==url.origin) return missing();
      const namespace=this.#env.HOME_DIRECTORY;
      const member=namespace
        ? await namespace.get(namespace.idFromName(this.#env.HOME_OBJECT)).membership(subject,projectId)
        : {role:'editor'};
      if (!member) return missing();
      grants.set(request,{projectId,actor:{id:subject},canWrite:canEditProject(member.role)});
      return this.fetch(request);
    }
    // The app verifies the subject. Resolve its current role here, then let the
    // project service enforce the grant exactly as it does for MCP writes.
    async productionLayout(subject,action,input,sessionDigest) {
      const runtime=this.#runtime(), projectId=this.#id();
      if (!runtime) return {status:404,value:{error:'Project unavailable.'}};
      let denied;
      const namespace = this.#env.HOME_DIRECTORY;
      if (namespace || sessionDigest !== undefined) {
        const directory = namespace?.get(namespace.idFromName(this.#env.HOME_OBJECT));
        const member = directory && await recheckBrowserMember(directory, subject, projectId, sessionDigest);
        if (!canEditProject(member?.role)) denied='Only an owner, admin or contributor can edit this layout.';
      }
      if (!isLayoutSubject(subject)) denied??='Sign in with a project editor account.';
      const request=new Request('https://project.invalid/api/projects/'+encodeURIComponent(projectId)+'/');
      grants.set(request,{projectId,actor:{id:subject},canWrite:!denied,denied});
      return this.#track(layoutReply(()=>runtime.service.editLayout(request,action,input)));
    }
    // Private binding for the account connector and browser. A fork grants
    // access to its own public copy only, never a normal project API grant.
    productionDesignRequest(name,input,identity) {
      return this.#track(productionDesignRequest(this.#runtime(),this.#env,name,input,identity));
    }
    productionDesignEvent(input) {
      return this.#track(productionDesignEvent(this.#runtime(),input));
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
    return {status:404,error:{code:'unavailable',message:'Fork proposals are unavailable.'}};
  try {
    validateToolArguments(input,descriptor.inputSchema);
    let actor=typeof subject==='string' && subject ? {id:subject} : null;
    const {projectId,...args}=input;
    const owner=member===true && Boolean(actor) && actor.id===designOwner(env,projectId);
    if (owner && runtime.mainAccess && ['merge_design_request','review_design_request'].includes(designRequestAction(name)))
      actor=await runtime.mainAccess.authorize(actor);
    const value=await runtime.designRequests.execute(name,args,{actor,owner});
    return {status:200,value,owner};
  } catch (error) {
    return projectError(error);
  }
}
