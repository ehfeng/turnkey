import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedWorker} from '../hosted/worker.mjs';
import {previewTypography} from '../server/preview-typography-node.mjs';

const origin='https://archive.example';
const base=origin+'/api/public/orchard/preview/'+'d'.repeat(64)+'/';
const policy="sandbox allow-scripts; default-src 'none'; script-src "+origin+"; style-src "+origin+
  "; connect-src "+origin+"; img-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
// Fixed public renderer from 5f70dd3, independent of a project's scene.
const css = 'html,body,main,canvas{width:100%;height:100%;margin:0;display:block}body{background:#e8ede7;color:#202923;font:16px system-ui}#status{position:fixed;inset:45% auto auto 50%;transform:translateX(-50%);padding:.65em 1em;border-radius:.5em;background:white}.stage-floor-navigation{position:absolute;top:.75rem;left:.75rem;padding:.45em .7em;border:1px solid #b6c2b8;border-radius:.4rem;background:white;color:inherit;font:inherit;cursor:pointer}.placement-issues{position:fixed;left:.75rem;bottom:.75rem;max-width:min(32rem,85vw);max-height:35vh;overflow:auto;padding:.65em 1em;background:white;color:#472f13;border:1px solid #9d7948;border-radius:.5em}.placement-issues summary{cursor:pointer}';

function fixture() {
  const reads=[];
  let source;
  const env={PROJECT_ID:'orchard',PROJECTS:{idFromName:id=>id,get:()=>({})}};
  const worker=createHostedWorker(()=>source,{
    fetch(request) {
      reads.push(request.url);
      assert.equal(request.headers.get('Cookie'),null);
      return new Response(previewTypography,{headers:{'Content-Type':'text/css'}});
    },
  });
  function fetch(file,{status=200,content=css,csp=policy,type='text/css',method='GET'}={}) {
    const headers={'Content-Security-Policy':csp,'Content-Type':type,'Cache-Control':'public,max-age=3600',
      ETag:'"original"','Access-Control-Allow-Origin':'*','Referrer-Policy':'no-referrer'};
    source=new Response(method==='HEAD'?null:content,{status,headers});
    return worker.fetch(new Request(base+file,{method,headers:{Cookie:'unrelated=1'}}),env);
  }
  return {fetch,reads,original:()=>source};
}

test('published fixed renderer loads embedded fonts and preserves all other sandbox directives',async()=>{
  const {fetch,reads}=fixture();
  for (const method of ['GET','HEAD']) {
    const doc=await fetch('index.html',{content:'<main></main>',type:'text/html; charset=utf-8',method});
    assert.equal(doc.headers.get('Content-Security-Policy'),policy+'; font-src data:');
    assert.equal(await doc.text(),method==='HEAD'?'':'<main></main>');
  }
  const response=await fetch('viewer.css');
  assert.deepEqual(reads,[origin+'/app/preview-typography.css']);
  assert.equal(response.headers.get('ETag'),null);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),'*');
  assert.equal(response.headers.get('Referrer-Policy'),'no-referrer');
  const result=await response.text();
  assert.ok(result.startsWith(css+'\n'));
  assert.ok(result.endsWith(previewTypography));
  assert.equal(result.match(/data:font\/woff2;base64,/g)?.length,6);
});

test('public renderer respects access denials, unknown policies, raw scripts and custom CSS',async()=>{
  const {fetch,reads,original}=fixture();
  for (const [file,opts] of [
    ['viewer.css',{status:404}],['viewer.css',{status:403}],['viewer.css',{method:'HEAD'}],
    ['viewer.js',{type:'text/javascript'}],['other/viewer.css',{}],
    ['index.html',{type:'text/html',csp:policy+"; font-src 'none'"}],
    ['viewer.css',{csp:"default-src 'none'"}],
  ]) {
    assert.equal(await fetch(file,opts),original(),file);
  }
  assert.deepEqual(reads,[]);
  const custom=css+'/* custom */';
  assert.equal(await (await fetch('viewer.css',{content:custom})).text(),custom);
});
