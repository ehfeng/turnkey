// The seed is a separate, private Durable Object. Never snapshot a compiler,
// even immediately after installation: its disk belongs to a project.
const image='cloudflare/debian-trixie';
export const snapshotRoute='/internal/os-snapshot';
const key='os-snapshot';
const retryDelay=5*60_000;
const recipe='trixie-1';

export function snapshotRevision(env) {
  const revision=env.SOURCE_OS_SNAPSHOT;
  if(revision===undefined||revision==='') return null;
  if(typeof revision!=='string'||!/^[A-Za-z0-9._-]{1,32}$/.test(revision))
    throw new TypeError('Invalid source OS snapshot revision.');
  return recipe+'-'+revision;
}

export function sourceSnapshotId(env) {
  const revision=snapshotRevision(env);
  if(!revision||!env.SOURCE_COMPUTE) return null;
  return env.SOURCE_COMPUTE.idFromName(JSON.stringify([
    'turnkey-os',recipe,env.SOURCE_OS_SNAPSHOT,env.SOURCE_BROWSER_RUNTIME==='chromium'?'chromium':'git'
  ]));
}

const options=env=>({
  entrypoint:['sleep','infinity'],enableInternet:true,
  instance:env.SOURCE_COMPUTE_CPU==='1'?{vcpu:1,memoryMib:4096,diskMb:8000}:'standard-1'
});

export const packageEnv=env=>({TURNKEY_INSTALL_CHROMIUM:env.SOURCE_BROWSER_RUNTIME==='chromium'?'1':'0'});
export const installPackages=`set --
if ! command -v git >/dev/null; then set -- git ca-certificates; fi
if [ "$TURNKEY_INSTALL_CHROMIUM" = 1 ] && [ ! -x /usr/bin/chromium ]; then set -- "$@" chromium; fi
if [ "$#" -gt 0 ]; then
  apt-get -qq update
  apt-get -qq install -y "$@"
fi`;

const checkOS=`test ! -e /opt/turnkey
test ! -e /tmp/turnkey-runtime.tgz
git --version
if [ "$TURNKEY_INSTALL_CHROMIUM" = 1 ]; then test -x /usr/bin/chromium; fi`;

async function check(container,env,script) {
  const command=await container.exec(['sh','-ec',script],{
    env:packageEnv(env),stdout:'ignore',stderr:'pipe'
  });
  const result=await command.output();
  if(result.exitCode!==0) throw new Error('Source OS check failed ('+result.exitCode+').');
}

const valid=snapshot=>typeof snapshot?.id==='string'&&snapshot.id.length>0;

// https://developers.cloudflare.com/containers/guides/snapshots/
// Only the seed ID serves this protocol. No request can set a snapshot.
export class SourceOSSeed {
  #creating=null;
  constructor(ctx,env) {this.ctx=ctx;this.env=env;}
  async #load() {
    const {container,storage}=this.ctx;
    const cached=await storage.get(key);
    if(valid(cached)) return {snapshot:cached,created:false};
    if(cached?.retryAt>Date.now()||typeof container.snapshotContainer!=='function') return null;
    if(container.running) await container.destroy();
    try {
      container.start({...options(this.env),image});
      await check(container,this.env,installPackages+'\napt-get clean\n'+checkOS);
      const snapshot=await container.snapshotContainer({name:'turnkey-'+recipe});
      if(!valid(snapshot)) throw new Error('Source OS snapshot unavailable.');
      await storage.put(key,snapshot);
      return {snapshot,created:true};
    } catch {
      // If the provider is unavailable, avoid a second apt install on
      // every cold start, including after the seed actor is evicted.
      await storage.put(key,{retryAt:Date.now()+retryDelay});
      return null;
    } finally {
      if(container.running) await container.destroy();
    }
  }
  async fetch(request) {
    const path=new URL(request.url).pathname;
    if(request.method==='POST'&&path===snapshotRoute) {
      const pending=this.#creating??=this.#load();
      try {
        const result=await pending;
        if(!result) return new Response(null,{status:503});
        return Response.json(result,{headers:{'Cache-Control':'no-store'}});
      } finally {if(this.#creating===pending) this.#creating=null;}
    }
    if(request.method==='POST'&&path===snapshotRoute+'/expired') {
      // A delayed failure must not evict a newer seed.
      const id=await request.text();
      const stored=await this.ctx.storage.get(key);
      if(valid(stored)&&stored.id===id) await this.ctx.storage.delete(key);
      return new Response(null,{status:204});
    }
    return new Response(null,{status:404});
  }
}

function seedRequest(env,id,suffix='',body) {
  return env.SOURCE_COMPUTE.get(id).fetch(new Request('http://compute'+snapshotRoute+suffix,{method:'POST',body}));
}

async function readSnapshot(env,id) {
  if(!id) return null;
  try {
    const response=await seedRequest(env,id);
    if(!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const {snapshot}=await response.json();
    return valid(snapshot)?snapshot:null;
  } catch {return null;}
}

// start() returns before the filesystem is available. The OS-only exec
// waits for startup and tests the disk before reading any runtime bytes.
// https://developers.cloudflare.com/containers/api/durable-object-container/#exec
export async function startContainer(container,env,labels) {
  const id=sourceSnapshotId(env);
  const snapshot=await readSnapshot(env,id);
  const config={...options(env),labels};
  if(snapshot) {
    try {
      container.start({...config,containerSnapshot:snapshot});
      await check(container,env,checkOS);
      return;
    } catch {
      if(container.running) await container.destroy();
      try {
        const result=await seedRequest(env,id,'/expired',snapshot.id);
        await result.body?.cancel();
      } catch { /* The seed is optional. Fall back once on a fresh disk. */ }
    }
  }
  container.start({...config,image});
}
