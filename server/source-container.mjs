// This Durable Object is reachable only through a private namespace binding.
// The authenticated archive contains Turnkey and its locked dependencies, never project code.
const setup = `set -eu
umask 022
mkdir -p /opt/turnkey
cat > /tmp/turnkey-runtime.tgz
echo "$TURNKEY_RUNTIME_SHA256  /tmp/turnkey-runtime.tgz" | sha256sum -c -
tar -xzf /tmp/turnkey-runtime.tgz -C /opt/turnkey
cd /opt/turnkey
chmod -R a+rX .
set --
if ! command -v git >/dev/null; then set -- git ca-certificates; fi
if [ "$TURNKEY_INSTALL_CHROMIUM" = 1 ] && [ ! -x /usr/bin/chromium ]; then set -- "$@" chromium; fi
if [ "$#" -gt 0 ]; then
  apt-get -qq update
  apt-get -qq install -y "$@"
fi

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

async function runtimeLabel(digest,policy) {
  if(!policy.length) return digest;
  // A policy change must also restart an already running compiler.
  const bytes=new TextEncoder().encode(JSON.stringify([digest,policy]));
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
}

export class SourceCompute {
  constructor(ctx,env) {this.ctx=ctx;this.env=env;}
  async start() {
    const {container}=this.ctx;
    const digest=this.env.SOURCE_RUNTIME_SHA256;
    const remote=this.env.SOURCE_REPOSITORY_REMOTE, id=this.env.SOURCE_REPOSITORY_ID;
    if(!/^[a-f0-9]{64}$/.test(digest)||!id||new URL(remote).protocol!=='https:')
      throw new Error('Configure the trusted runtime digest and exact project repository.');
    const configured=this.env.SOURCE_INCREMENTAL_RETAINED;
    const policy=typeof configured==='string' ? JSON.parse(configured) : configured??[];
    if(!Array.isArray(policy) || policy.length>128 ||
       policy.some(key=>typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))) throw new TypeError('Invalid retained builder policy.');
    const runtime=await runtimeLabel(digest,policy);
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
    if(container.running && (await container.inspect())?.labels?.runtime!==runtime) await container.destroy();
    if(container.running) {
      const port=await readyPort();
      if(port) return port;
    }
    if(!container.running) {
      container.start({image:'cloudflare/debian-trixie',entrypoint:['sleep','infinity'],instance:'standard-1',labels:{runtime},enableInternet:true});
      await container.setInactivityTimeout(20*60_000);
    }
    const archive=await this.env.SOURCE_RUNTIME.get('runtime/'+digest+'.tgz');
    if(!archive) throw new Error('The configured Turnkey runtime archive is missing.');
    const installation=await container.exec(['sh','-c',setup],{stdin:archive.body,env:{TURNKEY_RUNTIME_SHA256:digest,TURNKEY_INSTALL_CHROMIUM:this.env.SOURCE_BROWSER_RUNTIME==='chromium'?'1':'0'},stdout:'ignore',stderr:'pipe'});
    const result=await installation.output();
    if(result.exitCode!==0) throw new Error('Turnkey runtime setup failed ('+result.exitCode+'): '+new TextDecoder().decode(result.stderr).slice(-1200));
    const server=await container.exec(['node','--input-type=module','-e',launch],{
      cwd:'/opt/turnkey',user:'65534:65534',env:{TURNKEY_RUNTIME_SHA256:digest,TURNKEY_REMOTES:JSON.stringify({[id]:remote}),HOME:'/tmp',
        ...(policy.length?{TURNKEY_INCREMENTAL_RETAINED:JSON.stringify(policy)}:{}),
        ...(this.env.SOURCE_BROWSER_RUNTIME==='chromium'?{TURNKEY_SOURCE_BROWSER:'/usr/bin/chromium'}:{})},stdout:'ignore',stderr:'pipe'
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
      if(port) return port;
      if(i+1<probes) await new Promise(resolve=>setTimeout(resolve,i<8?250:1000));
    }
    throw new Error('Source compute did not pass its readiness check.');
  }
  async fetch(request) {
    if(!this.starting) this.starting=this.start().catch(error=>{this.starting=null;throw error;});
    const port=await this.starting;
    try {
      await this.ctx.storage.setAlarm(Date.now()+20*60_000);
      return await port.fetch(request);
    } catch(error) {this.starting=null;throw error;}
  }
  async alarm() {
    this.starting=null;
    if(this.ctx.container.running) await this.ctx.container.destroy();
  }
}
