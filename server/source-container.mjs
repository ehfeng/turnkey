import {SourceOSSeed,installPackages,packageEnv,snapshotRevision,snapshotRoute,sourceSnapshotId,startContainer} from './source-container-os.mjs';
import {elapsedMs} from './elapsed-ms.mjs';
import {withComputeTiming} from './source-compute-timing.mjs';
import {sha256Hex} from '../shared/digest.mjs';

export {sourceSnapshotId};
const idle=20*60_000;
const speculativeIdle=2*60_000;

// This Durable Object is reachable only through a private namespace binding.
// The authenticated archive contains Turnkey and its locked dependencies, never project code.
const setup = `set -eu
umask 022
# Only the archive reader consumes stdin. A fresh disk installs the OS
# packages once, in parallel with transferring and unpacking the runtime.
(
${installPackages}
) </dev/null &
packages=$!
mkdir -p /opt/turnkey
cat > /tmp/turnkey-runtime.tgz
echo "$TURNKEY_RUNTIME_SHA256  /tmp/turnkey-runtime.tgz" | sha256sum -c -
tar -xzf /tmp/turnkey-runtime.tgz -C /opt/turnkey
cd /opt/turnkey
chmod -R a+rX .
wait "$packages"

# Legacy archives and incompatible native bindings take the locked install path.
if [ ! -f .runtime-platform ] || ! node --input-type=module -e '
  if (process.argv[1] !== process.platform+"-"+process.arch) process.exit(1);
  await Promise.all([import("rolldown"), import("lightningcss")]);
' "$(cat .runtime-platform)"; then
  npm ci --ignore-scripts --no-audit --no-fund --omit=dev
fi`;

const launch = `import {createSourceComputeServer} from './server/source-compute-node.mjs';
createSourceComputeServer({remotes:JSON.parse(process.env.TURNKEY_REMOTES),runtimeDigest:process.env.TURNKEY_RUNTIME_SHA256,
  incrementalPolicy:JSON.parse(process.env.TURNKEY_INCREMENTAL_RETAINED ?? '[]')}).listen(8080,'0.0.0.0');`;

const hashLabel=values=>sha256Hex(new TextEncoder().encode(JSON.stringify(values)));
const forbidden=()=>new Response('Forbidden',{status:403,headers:{'Cache-Control':'no-store'}});

// A named entry point makes a missing host contract a bundling error. Older
// constructors would silently ignore an extra argument.
export function createHostedSourceCompute(ctx,env,host) {
  if(!host) throw new TypeError('A source compute host is required.');
  return new SourceCompute(ctx,env,host);
}

export class SourceCompute {
  #host;
  #session=null;
  #seed=null;
  #pending=0;
  #lease=speculativeIdle;
  #closing=null;
  constructor(ctx,env,host) {
    this.ctx=ctx;
    if(host!==undefined) {
      for(const name of ['seedEnvironment','allowSeedRequest','resolveRequest']) {
        if(typeof host?.[name]!=='function') throw new TypeError('Incomplete source compute host.');
      }
      this.#host=host;
    }
    // A shared seed needs only the OS recipe and namespace. Never retain a
    // project registry or a capability on the seed instance.
    const os=host ? host.seedEnvironment(ctx,env) : env;
    const seed=os && sourceSnapshotId(os);
    if(seed && ctx.id?.equals(seed)) {
      this.env=os;
      this.#seed=new SourceOSSeed(ctx,os);
    } else {
      if(host && os!==undefined) throw new TypeError('Unexpected source seed identity.');
      this.env=env;
    }
  }
  async start() {
    if(this.#host) throw new Error('A shared compiler requires an authorized request.');
    return (await this.#open(false,this.env)).port;
  }
  async #ready(prewarm,env,scope) {
    const {container}=this.ctx;
    const digest=env.SOURCE_RUNTIME_SHA256;
    const remote=env.SOURCE_REPOSITORY_REMOTE, id=env.SOURCE_REPOSITORY_ID;
    if(!/^[a-f0-9]{64}$/.test(digest)||!id||new URL(remote).protocol!=='https:')
      throw new Error('Configure the trusted runtime digest and exact project repository.');
    const configured=env.SOURCE_INCREMENTAL_RETAINED;
    const policy=typeof configured==='string' ? JSON.parse(configured) : configured??[];
    if(!Array.isArray(policy) || policy.length>128 ||
       policy.some(key=>typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))) throw new TypeError('Invalid retained builder policy.');
    const readyPort=async signal=>{
      try {
        // A refused connection can leave a failed tunnel on the old handle.
        // Look up the port after startup and again on each health retry.
        const port=container.getTcpPort(8080);
        const result=await port.fetch('http://compute/health',{signal});
        if(!result.ok) {
          await result.body?.cancel();
          return null;
        }
        return (await result.json()).runtimeDigest===digest ? port : null;
      } catch {return null;}
    };
    // A deployment can change the Git allowlist or retained policy while
    // the runtime bytes stay the same. Check both before reusing a container.
    const labels={runtime:digest};
    if(this.#host) {
      // The host supplies the full authorized identity, including the
      // repository, runtime, retained policy and machine configuration.
      if(scope!==null) labels.sourceScope=await sha256Hex(new TextEncoder().encode(scope));
    } else {
      if(policy.length) labels.runtime=await hashLabel([digest,policy]);
      labels.repository=await hashLabel([id,remote]);
      if(env.SOURCE_COMPUTE_CPU==='1') labels.cpu='1';
      const revision=snapshotRevision(env);
      if(revision) labels.os=revision;
      if(env.SOURCE_BROWSER_RUNTIME==='chromium') labels.browser='chromium';
    }
    if(container.running) {
      const running=(await container.inspect())?.labels;
      if(['runtime','repository','cpu','os','browser','sourceScope'].every(key=>running?.[key]===labels[key])) {
        // A transient tunnel failure must not discard a healthy compiler
        // and its jobs. Retry only the read-only probe, never a client call.
        // Give an occupied compiler more time on the initial probe.
        let port=await readyPort(AbortSignal.timeout(10_000));
        for(let i=0;!port&&container.running&&i<2;i++) {
          await new Promise(resolve=>setTimeout(resolve,250));
          port=await readyPort(AbortSignal.timeout(1000));
        }
        if(port) return {port,reused:true};
      }
      if(container.running) await container.destroy();
    }
    await startContainer(container,env,labels);
    await container.setInactivityTimeout(prewarm?speculativeIdle:idle);
    const archive=await env.SOURCE_RUNTIME.get('runtime/'+digest+'.tgz');
    if(!archive) throw new Error('The configured Turnkey runtime archive is missing.');
    const installation=await container.exec(['sh','-c',setup],{stdin:archive.body,env:{TURNKEY_RUNTIME_SHA256:digest,...packageEnv(env)},stdout:'ignore',stderr:'pipe'});
    const result=await installation.output();
    if(result.exitCode!==0) throw new Error('Turnkey runtime setup failed ('+result.exitCode+'): '+new TextDecoder().decode(result.stderr).slice(-1200));
    const server=await container.exec(['node','--input-type=module','-e',launch],{
      cwd:'/opt/turnkey',user:'65534:65534',env:{TURNKEY_RUNTIME_SHA256:digest,TURNKEY_REMOTES:JSON.stringify({[id]:remote}),HOME:'/tmp',
        ...(policy.length?{TURNKEY_INCREMENTAL_RETAINED:JSON.stringify(policy)}:{}),
        ...(env.SOURCE_BROWSER_RUNTIME==='chromium'?{TURNKEY_SOURCE_BROWSER:'/usr/bin/chromium'}:{})},stdout:'ignore',stderr:'pipe'
    });
    let stopped=null;
    void server.output().then(output=>{stopped='exit '+output.exitCode+' '+new TextDecoder().decode(output.stderr).slice(-1200);},
      error=>{stopped=error.message;});
    // Poll quickly for the first two seconds, then allow a slower cold
    // start without increasing the number of container requests.
    const probes=40;
    for(let i=0;i<probes;i++) {
      if(stopped) throw new Error('Source compute stopped during startup: '+stopped);
      const port=await readyPort(AbortSignal.timeout(1000));
      if(port) return {port,reused:false};
      if(i+1<probes) await new Promise(resolve=>setTimeout(resolve,i<8?250:1000));
    }
    throw new Error('Source compute did not pass its readiness check.');
  }
  async #open(prewarm,env,scope) {
    if(this.#seed) throw new Error('OS seed cannot serve compiler requests.');
    const started=performance.now();
    const {container,storage}=this.ctx;
    try {
      const {port,reused}=await this.#ready(prewarm,env,scope);
      // Only preserve an existing alarm when reusing the same compiler.
      const previous=prewarm&&reused?await storage.getAlarm():null;
      const remaining=previous?Math.max(1000,Math.min(previous-Date.now(),idle)):speculativeIdle;
      if(reused) await container.setInactivityTimeout(prewarm?remaining:idle);
      if(prewarm&&!previous) await storage.setAlarm(Date.now()+speculativeIdle);
      return {port,speculative:prewarm&&remaining<idle,reused,startupMs:reused?undefined:elapsedMs(started)};
    } catch(error) {
      if(container.running) await container.destroy();
      throw error;
    }
  }
  async fetch(request) {
    if(this.#seed) {
      if(this.#host && this.#host.allowSeedRequest(request)!==true) return forbidden();
      return this.#seed.fetch(request);
    }
    let env=this.env,scope;
    if(this.#host) {
      const resolved=await this.#host.resolveRequest(this.ctx,env,request);
      if(!(resolved?.request instanceof Request) || !resolved.env ||
         (resolved.scope!==null && (typeof resolved.scope!=='string' || !resolved.scope))) return forbidden();
      ({request,env,scope}=resolved);
    }
    const path=new URL(request.url).pathname;
    if(path.startsWith(snapshotRoute)) return new Response(null,{status:404});
    const prewarm=path==='/prewarm';
    if(prewarm&&request.method!=='POST') return new Response(null,{status:405});
    const job=request.method==='POST' && /^\/jobs\/[^/]+$/.test(path);
    const started=job?performance.now():undefined;
    if(this.#closing) await this.#closing;
    if(!this.#pending&&!this.ctx.container.running) this.#session=null;
    if(this.#session && this.#session.scope!==scope) return forbidden();
    if(!prewarm||!this.#session) this.#lease=prewarm?speculativeIdle:idle;
    this.#pending++;
    const prior=this.#session;
    const opening=this.#session??={scope,promise:this.#open(prewarm,env,scope),ready:false,prewarm};
    // Snapshot before awaiting. Multiple callers can join the same startup
    // at different times, including one started by a speculative hint.
    const {ready,prewarm:computePrewarm}=opening;
    try {
      const session=await opening.promise;
      opening.ready=true;
      if(prewarm) return Response.json({ok:true,runtimeDigest:env.SOURCE_RUNTIME_SHA256});
      opening.prewarm=false;
      const timing=job && {
        computeState:ready?'ready':prior?'join':session.reused?'reused':'cold',
        computePrewarm,computeWaitMs:elapsedMs(started),
        computeStartupMs:ready&&!computePrewarm?undefined:session.startupMs
      };
      if(session.speculative) {
        await (session.promoting??=this.ctx.container.setInactivityTimeout(idle));
        session.speculative=false;
      }
      await this.ctx.storage.setAlarm(Date.now()+idle);
      const response=await session.port.fetch(request);
      return timing && response.ok ? withComputeTiming(response,timing) : response;
    } catch(error) {
      if(this.#session===opening) this.#session=null;
      throw error;
    } finally {this.#pending--;}
  }
  async alarm() {
    // While an alarm is running, getAlarm() returns null unless a newer
    // lease has already been scheduled. Never close a newly renewed session.
    if(await this.ctx.storage.getAlarm()) return;
    if(this.#pending) return this.ctx.storage.setAlarm(Date.now()+this.#lease);
    this.#session=null;
    if(this.ctx.container.running) {
      this.#closing=this.ctx.container.destroy();
      try {await this.#closing;} finally {this.#closing=null;}
    }
  }
}
