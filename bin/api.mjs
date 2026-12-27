import {readFile} from 'node:fs/promises';
import {text} from 'node:stream/consumers';
import {parseArgs} from 'node:util';
import {accountOrigin,login,logout,savedToken,scriptToken} from './credentials.mjs';

const usage={
  login:'turnkey login [--origin URL] --callback-port PORT [--write]',
  logout:'turnkey logout [--origin URL]',
  api:'turnkey api <openapi|operation> [--origin URL] [--project-id ID] [--input FILE|-]'
};

async function input(file,projectId) {
  let args={};
  if(file!==undefined) {
    const data=file==='-' ? await text(process.stdin) : await readFile(file,'utf8');
    try {args=JSON.parse(data);} catch {throw Error('Expected valid JSON in --input.');}
    if(!args || Array.isArray(args) || typeof args!=='object') throw Error('Expected a JSON object in --input.');
  }
  if(projectId!==undefined) {
    if(Object.hasOwn(args,'projectId') && args.projectId!==projectId)
      throw Error('--project-id and input projectId must match.');
    args.projectId=projectId;
  }
  return args;
}

async function api(origin,name,values) {
  const discovery=name==='openapi';
  if(!/^[a-z][a-z0-9_]*$/.test(name) || (discovery && values.input!==undefined)) throw Error(usage.api);
  const url=new URL('/api/v1/'+(discovery?'openapi.json':name),origin);
  const request={redirect:'error',headers:{Accept:'application/json'}};
  if(discovery) {
    if(values['project-id']!==undefined) url.searchParams.set('projectId',values['project-id']);
  } else {
    request.method='POST';
    request.headers['Content-Type']='application/json';
    request.body=JSON.stringify(await input(values.input,values['project-id']));
  }
  request.headers.Authorization='Bearer '+(scriptToken(url) || await savedToken(origin));
  const response=await fetch(url,request);
  let data;
  try {data=await response.json();} catch {throw Error('Expected a JSON response from Turnkey (HTTP '+response.status+').');}
  if(!response.ok) {
    if(data?.error?.code && data.error.message) {
      console.error(JSON.stringify({error:data.error}));
      process.exitCode=1;
      return;
    }
    throw Error('Turnkey request failed (HTTP '+response.status+').');
  }
  return data;
}

export async function accountCommand(command,args) {
  const string={type:'string'};
  const {values,positionals}=parseArgs({args,allowPositionals:true,options:{
    origin:string,help:{type:'boolean',short:'h'},
    ...(command==='login'?{'callback-port':string,write:{type:'boolean'}}:{}),
    ...(command==='api'?{input:string,'project-id':string}:{})
  }});
  if(values.help) {console.log('Usage: '+usage[command]);return;}
  if(positionals.length!==(command==='api'?1:0)) throw Error(usage[command]);
  const origin=accountOrigin(values.origin);
  if(command==='login') return login(origin,Number(values['callback-port']??process.env.TURNKEY_CALLBACK_PORT),values.write);
  if(command==='logout') return logout(origin);
  return api(origin,positionals[0],values);
}
