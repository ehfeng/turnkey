import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

async function result(rpc,method,params) {
  const response=await rpc(method,params);
  assert.equal(response.status,200);
  const {result,error}=await response.json();
  assert.equal(error,undefined);
  assert.ok(!result.isError,result.content?.[0].text);
  return result;
}

test('both read-only MCP routes compare saved designs without granting viewer access',async t=>{
  const {directory,request,login,settle,env}=homeApp(t);
  env.APP_ASSETS={fetch:req=>new Response(new URL(req.url).pathname)};
  const cookie=await login('owner');
  const {id:projectId}=(await directory.changeHome('owner','create',{name:'Gallery',slug:'gallery',requestId:'gallery'})).project;
  const call=(rpc,name,args)=>result(rpc,'tools/call',{name,arguments:{projectId,...args}});
  const editor=await connectRpc(request,cookie);
  const {structuredContent:image}=await call(editor,'upload_floor_plan',{pngBase64});
  const roomId='gallery';
  const {structuredContent:{revisionId:from}}=await call(editor,'initialize_project',
    setupArguments(image.id,{roomId,levelId:'loft'}));
  const {structuredContent:{revisionId:to}}=await call(editor,'apply_project_edits',{
    branch:'main',baseRevisionId:from,operationId:'window',message:'Window over desk',
    edits:[{type:'add_window',id:'awning',wallId:'gallery-wall-0',offsetMm:500,widthMm:1000,heightMm:900,sillMm:800}],
  });
  await settle();
  for (const path of ['/mcp','/api/projects/'+projectId+'/mcp']) {
    const rpc=await connectRpc(request,cookie,path,'turnkey:read');
    const {tools}=await result(rpc,'tools/list');
    const tool=tools.find(row=>row.name==='compare_revisions');
    assert.deepEqual(tool.securitySchemes,[{type:'oauth2',scopes:['turnkey:read']}]);
    assert.ok(tool.inputSchema.properties.roomId);
    assert.ok(!tool.inputSchema.required.includes('roomId'));
    const {structuredContent:doc}=await call(rpc,'get_model_documentation',{topic:'tool/compare_revisions'});
    assert.deepEqual(doc.inputSchema,tool.inputSchema);
    assert.deepEqual(doc.outputSchema,tool.outputSchema);
    const uri=tool._meta.ui.resourceUri;
    assert.equal(tool._meta['openai/outputTemplate'],uri);
    const listed=(await result(rpc,'resources/list')).resources.find(item=>item.uri===uri);
    const {contents:[app]}=await result(rpc,'resources/read',{uri});
    assert.equal(app._meta['openai/widgetDomain'],origin);
    assert.ok(!app._meta.ui.domain);
    assert.deepEqual(app._meta['openai/widgetCSP'].redirect_domains,[origin]);
    assert.deepEqual(app._meta['openai/widgetCSP'].resource_domains,[origin]);
    assert.deepEqual(app._meta.ui.csp,{connectDomains:[],resourceDomains:[origin]});
    assert.deepEqual(listed._meta.ui,app._meta.ui);
    assert.ok(app.text.includes(origin+'/app/render-page.js?v='));
    assert.ok(!app.text.includes(projectId));
    const compare=args=>call(rpc,'compare_revisions',{from,to,...args});
    const {structuredContent:diff,_meta,content}=await compare({roomId});
    assert.equal(diff.comparison.roomId,roomId);
    assert.equal(diff.comparison.labelB,'Window over desk');
    assert.ok(diff.groups.length>0);
    assert.deepEqual(JSON.parse(content[0].text),diff);
    assert.equal(_meta.comparisonImages.length,2);
    assert.deepEqual(_meta.comparisonScene.map(state=>state.model.openings.length),[0,1]);
    assert.ok(!JSON.stringify(_meta.comparisonScene).includes(projectId));
    assert.ok(!Object.hasOwn(diff,'comparisonScene'));
    assert.ok(!Object.hasOwn(diff,'comparisonImages'));
    const url=new URL(diff.viewerUrl);
    assert.equal(url.origin,origin);
    assert.deepEqual(Object.fromEntries(url.searchParams),{projectId,revision:from,compareTo:to,room:roomId});
    const viewed=await request(url,{headers:{Cookie:cookie}});
    assert.equal(viewed.status,200);
    assert.equal(await viewed.text(),'/app/workspace/design.html');
    assert.notEqual((await request(url)).status,200);
    assert.notEqual((await request(url,{headers:{Cookie:await login('outsider')}})).status,200);
    const missing=await compare({roomId:'absent'});
    assert.deepEqual(missing.structuredContent.changes,diff.changes);
    assert.ok(!missing._meta?.comparisonImages);
    assert.ok(!missing._meta?.comparisonScene);
    assert.ok(!new URL(missing.structuredContent.viewerUrl).searchParams.has('room'));
    const same=await compare({to:from});
    assert.deepEqual(same.structuredContent.changes,[]);
    assert.ok(!new URL(same.structuredContent.viewerUrl).searchParams.has('compareTo'));
  }
});
