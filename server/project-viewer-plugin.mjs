// Mount the installed database editor in an existing host. Keep the isolated
// build independent of the host's page transforms, project model and filesystem.
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {build} from 'vite';

const root=fileURLToPath(new URL('../',import.meta.url));
const prefix='project-editor/';
const mime={html:'text/html; charset=utf-8',js:'application/javascript',css:'text/css',woff2:'font/woff2'};

async function compile() {
  const result=await build({root,configFile:false,base:'/'+prefix,publicDir:false,logLevel:'error',
    build:{write:false,assetsDir:'bundle',rollupOptions:{input:join(root,'design.html')}}});
  const files=new Map();
  for(const bundle of Array.isArray(result)?result:[result]) {
    for(const entry of bundle.output) {
      const name=entry.fileName==='design.html'?entry.fileName:prefix+entry.fileName;
      files.set(name,entry.type==='chunk'?entry.code:entry.source);
    }
  }
  return files;
}

export function projectViewerPlugin() {
  let compiled;
  return {
    name:'turnkey-database-project-editor',
    configureServer(server) {
      server.middlewares.use(async(req,res,next)=>{
        const path=new URL(req.url,'http://localhost').pathname.slice(1);
        if((req.method!=='GET'&&req.method!=='HEAD') || (path!=='design.html'&&!path.startsWith(prefix))) return next();
        try {
          compiled??=compile().catch(error=>{compiled=undefined;throw error;});
          const bytes=(await compiled).get(path);
          if(bytes===undefined) {res.writeHead(404).end();return;}
          res.setHeader('Content-Type',mime[path.split('.').at(-1)]??'application/octet-stream');
          res.end(req.method==='HEAD'?undefined:bytes);
        } catch(error) {next(error);}
      });
    },
    async generateBundle() {
      for(const [fileName,source] of await compile()) this.emitFile({type:'asset',fileName,source});
    },
  };
}
