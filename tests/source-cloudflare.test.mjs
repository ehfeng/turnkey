import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCloudflareSourceHost,serveCloudflareSourcePreview} from '../server/source-cloudflare.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
test('private source preview binds a retained inventory to an authorized actor, output and isolated origin',async()=>{
  const secret='p'.repeat(48);
  const storage=new Map();
  const bucket={
    head:async key=>storage.has(key),
    put:async(key,body,opts)=>{const bytes=Buffer.from(await new Response(body).arrayBuffer());if(opts) assert.equal(digest(bytes),opts.sha256);storage.set(key,bytes);},
    get:async key=>storage.has(key)?new Response(storage.get(key)):null
  };
  const files={'index.html':'html','scene.json':'{"s":1}','viewer.css':'css','viewer.js':'js'};
  const inventory=Object.fromEntries(Object.entries(files).map(([name,value])=>[name,digest(value)]));
  const outputId=digest(JSON.stringify(inventory));
  let revoked=false;
  const repo={info:async()=>({id:'private',remote:'https://example.invalid/private'}),createToken:async()=>({id:'t',plaintext:'ephemeral'}),
    revokeToken:async id=>{assert.equal(id,'t');revoked=true;}};
  const runtimeDigest=digest('turnkey-release');
  let runningRelease=runtimeDigest;
  const compute={async fetch(req){
    const path=new URL(req.url).pathname;
    if(path.endsWith('/build')) {
      assert.equal((await req.json()).token,'ephemeral');
      return Response.json({status:'ready',runtimeDigest:runningRelease,manifest:{files:inventory},outputId,roomFingerprints:{atelier:digest('room')}});
    }
    if(path.includes('/output/')) {
      const bytes=files[path.split('/').at(-1)];
      return new Response(bytes,{headers:{'Content-Length':String(bytes.length)}});
    }
    return Response.json({});
  }};
  const previewOrigin='https://preview.invalid';
  const host=createCloudflareSourceHost({projectId:'atelier',artifacts:{get:async()=>repo},name:'house',id:'private',initialCommit:'c'.repeat(40),compute,
    runtimeDigest,bucket,retained:{get:async()=>null},previewOrigin,previewSecret:secret});
  const result=await host.build({projectId:'atelier',sourceCommit:'c'.repeat(40),state:{}});
  assert.equal(result.outputId,outputId);assert.ok(revoked);
  runningRelease=digest('previous release');
  await assert.rejects(host.build({projectId:'atelier',sourceCommit:'c'.repeat(40),state:{}}),/configured Turnkey release/);
  const start=new Request('https://app.invalid'+result.viewerUrl);
  const auth={canView:(id,actor)=>id===outputId && actor==='invited'};
  assert.equal((await host.previewRoute(start,auth,'other')).status,404);
  const redirect=await host.previewRoute(start,auth,'invited');
  assert.equal(redirect.status,302);
  const link=new URL(redirect.headers.get('Location'));
  const serve=async u=>serveCloudflareSourcePreview(new Request(u),{bucket,previewSecret:secret,allowedOrigin:previewOrigin});
  assert.equal(await (await serve(link)).text(),'html');
  assert.equal(await (await serve(new URL('./scene.json',link))).text(),files['scene.json']);
  assert.equal((await serve(new URL('./unlisted.json',link))).status,404);
  assert.equal((await serve(link.href.replace(link.host,'wrong.invalid'))).status,404);
  const parts=link.pathname.split('/');parts[2]='0'.repeat(64);
  assert.equal((await serve(new URL(parts.join('/'),previewOrigin))).status,404);
});
