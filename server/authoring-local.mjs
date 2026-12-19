import { Worker } from 'node:worker_threads';
import { createServer } from 'node:http';
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir,mkdtemp,readFile,rename,rm,writeFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { sourcePreviewOutput } from './authoring-output.mjs';

export function compileSourceInWorker(inputs) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL('./authoring-child.mjs',import.meta.url),{
      workerData:inputs,execArgv:[],resourceLimits:{maxOldGenerationSizeMb:384}
    });
    const timeout = setTimeout(() => {reject(Error('Source preview build timed out.'));void worker.terminate();},60_000);
    worker.once('message',message => message.error ? reject(Object.assign(Error(message.error),{details:message.details})) : resolve(message.result));
    worker.once('error',reject);
    worker.once('exit',code => {clearTimeout(timeout);if(code) reject(Error('Source builder exited with code '+code));});
  });
}
const media = new Map([['index.html','text/html; charset=utf-8'],['viewer.css','text/css'],['viewer.js','text/javascript']]);

export async function startLocalSourcePreview({directory,repositoryPath,projectId}) {
  const root = join(directory,'source-previews');
  await mkdir(root,{recursive:true,mode:0o700});
  const signingKey = randomBytes(32);
  const signature = (id,expiry) => createHmac('sha256',signingKey).update(id+'/'+expiry).digest('hex');
  const server = createServer(async(req,res) => {
    const deny = () => {res.writeHead(404);res.end();};
    if (req.headers.host !== '127.0.0.1:'+server.address().port || !['GET','HEAD'].includes(req.method)) return deny();
    const path = new URL(req.url,'http://127.0.0.1').pathname;
    const match = /^\/([a-f\d]{64})\/(\d{1,14})\/([a-f\d]{64})\/(index\.html|viewer\.(?:css|js)|scene\.json|blobs\/[a-f\d]{64})$/.exec(path);
    if (!match) return deny();
    const [,id,expiry,mac,name] = match;
    if (+expiry<Date.now() || !timingSafeEqual(Buffer.from(mac),Buffer.from(signature(id,expiry)))) return deny();
    try {
      const data = await readFile(join(root,id,name));
      const origin = 'http://'+req.headers.host;
      res.writeHead(200,{'Content-Type':media.get(name) ?? 'application/json','Cache-Control':'no-store',
        'Referrer-Policy':'no-referrer','Access-Control-Allow-Origin':'*','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; script-src "+origin+"; style-src "+origin+"; connect-src "+origin+"; img-src data: blob:; base-uri 'none'; form-action 'none'"});
      res.end(req.method==='HEAD'?undefined:data);
    } catch { deny(); }
  });
  await new Promise((resolve,reject) => {server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const routeBase = '/api/projects/'+encodeURIComponent(projectId)+'/source-previews/';
  return {
    async retainedSceneFingerprint(outputId) {
      if (!/^[a-f0-9]{64}$/.test(outputId)) return null;
      try {
        const {files}=JSON.parse(await readFile(join(root,outputId,'manifest.json'),'utf8'));
        return createHash('sha256').update(JSON.stringify(files)).digest('hex')===outputId ? files['scene.json'] : null;
      }catch{return null;}
    },
    async build({sourceCommit,state,view={},draftPreview=false}) {
      try {
        const result = await compileSourceInWorker({repositoryPath,sourceCommit,state,draftPreview,blobRoot:join(directory,'blobs')});
        const output = await sourcePreviewOutput(result);
        const temp = await mkdtemp(join(root,'.build-'));
        try {
          for (const [name,bytes] of output.files) {
            const path = join(temp,name);
            await mkdir(dirname(path),{recursive:true});
            await writeFile(path,bytes,{mode:0o600});
          }
          await writeFile(join(temp,'manifest.json'),JSON.stringify(output.manifest),{mode:0o600});
          try {await rename(temp,join(root,output.outputId));}
          catch(error) {if (!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error;}
        } finally {await rm(temp,{recursive:true,force:true});}
        const {outputId,roomFingerprints,sharedFingerprint}=output;
        const still=view.includeStill ? await (await import('./authoring-still.mjs')).captureSourceStill(output.files,view.roomId,view.orbitDeg) : null;
        const validation=result.strictValidated ? {strictValidated:true} : {draftPreview:true};
        return {status:'ready',...validation,...(output.diagnostics ? {diagnostics:output.diagnostics} : {}),...(still?{still}:{}),
          outputId,viewerUrl:routeBase+outputId+'/index.html',sceneFingerprint:output.manifest.files['scene.json'],
          roomFingerprints,sharedFingerprint};
      } catch(error) {return {status:'failed',diagnostics:[{message:error.message,...error.details}]};}
    },
    async route(request) {
      const url = new URL(request.url);
      const match = /^([a-f\d]{64})\/index\.html$/.exec(url.pathname.slice(routeBase.length));
      if (!['GET','HEAD'].includes(request.method) || !match) return new Response(null,{status:404});
      const expiry = String(Date.now()+60*60*1000), id=match[1];
      return new Response(null,{status:302,headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
        Location:'http://127.0.0.1:'+server.address().port+'/'+id+'/'+expiry+'/'+signature(id,expiry)+'/index.html'+url.search}});
    },
    close:() => new Promise(resolve => server.close(resolve))
  };
}
