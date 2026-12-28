// Copy this file beside node_modules in an empty install of the packed archive.
// It deliberately uses only the package's published entry points.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectStore} from 'turnkey/project-store';
import {createProjectService} from 'turnkey/project-api';
import {handleProjectMcpRequest} from 'turnkey/project-mcp';

test('the packaged MCP compares two pinned designs after the branch advances', async t => {
  const projectId='garden-workshop',levelId='terrace',roomId='weaving-room';
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=createProjectStore({projectId,sql:{exec:(query,...args)=>db.prepare(query).all(...args)},
    transaction(fn) {
      db.exec('BEGIN');
      try { const result=fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  });
  const actor={id:'designer'};
  const {revisionId:from}=store.initializeProject({actor,operationId:'survey',state:{
    model:{schemaVersion:1,levels:[{id:levelId,name:'Terrace',elevationMm:0}],
      rooms:[{id:roomId,name:'Weaving room',levelId,polygonMm:[[0,0],[4600,0],[4600,3200],[0,3200]]}],
      walls:[],openings:[]},
    catalog:{assets:[{id:'loom',widthMm:1200,depthMm:800,heightMm:1000,
      placementEnvelope:{support:'floor',minMm:[-600,-400,0],maxMm:[600,400,1000]}}]},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[
      {id:'floor-loom',roomId,assetRevision:'loom',xMm:900,yMm:1400,zMm:0,yawDeg:0}]},
    boards:{},viewer:{},
  }});
  const move=(baseRevisionId,xMm)=>store.applyEdits({actor,branch:'main',baseRevisionId,operationId:'move-'+xMm,
    edits:[{type:'move_furniture',id:'floor-loom',pose:{xMm}}]}).revisionId;
  const to=move(from,3600);
  const newest=move(to,2100);
  const writes=()=>db.prepare('SELECT total_changes() AS n').get().n;
  const before=writes();
  const service=createProjectService({store,authorize:(_request,{action})=>action==='read'?{actor:{id:'reader'}}:null});
  const origin='https://workshop.example';
  async function rpc(method,params={}) {
    const response=await handleProjectMcpRequest(new Request(origin+'/mcp',{
      method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    }),service);
    assert.equal(response.status,200);
    const {result,error}=await response.json();
    assert.equal(error,undefined);
    assert.ok(!result.isError,result.content?.[0].text);
    return result;
  }
  const call=(name,args)=>rpc('tools/call',{name,arguments:{projectId,...args}});
  const tool=(await rpc('tools/list')).tools.find(item=>item.name==='compare_revisions');
  assert.equal(tool.annotations.readOnlyHint,true);
  const uri=tool._meta?.ui?.resourceUri;
  assert.match(uri,/^ui:\/\//);
  assert.equal(tool._meta['openai/outputTemplate'],uri);
  assert.ok((await rpc('resources/list')).resources.some(item=>item.uri===uri));
  const {contents:[app]}=await rpc('resources/read',{uri});
  assert.equal(app.mimeType,'text/html;profile=mcp-app');
  assert.match(app.text,/ui\/notifications\/tool-result/);
  assert.match(app.text,/View in 3D/);
  assert.match(app.text,/ui\/request-display-mode/);
  assert.doesNotMatch(app.text,/Explore 3D/);
  assert.equal(app._meta.ui.preferredDisplayMode,'inline');
  assert.deepEqual(app._meta.ui.availableDisplayModes,['inline','fullscreen']);
  assert.deepEqual(app._meta['openai/ui'],{preferredDisplayMode:'inline',availableDisplayModes:['inline','fullscreen']});
  assert.ok(!app.text.includes(projectId));

  const result=await call('compare_revisions',{from,to});
  const diff=result.structuredContent;
  assert.equal(diff.fromRevisionId,from);
  assert.equal(diff.toRevisionId,to);
  assert.deepEqual(diff.changes.map(({before,after})=>[before,after]),[[900,3600]]);
  const url=new URL(diff.viewerUrl);
  assert.equal(url.origin,origin);
  assert.equal(url.searchParams.get('projectId'),projectId);
  assert.equal(url.searchParams.get('revision'),from);
  assert.equal(url.searchParams.get('compareTo'),to);
  assert.ok(result.content.some(block=>block.text?.includes(diff.viewerUrl)));
  const scene=result._meta.comparisonScene;
  assert.deepEqual(scene.map(state=>state.design.instances[0].xMm),[900,3600]);
  assert.equal(diff.comparisonScene,undefined);
  assert.match(app.text,/\/app\/render-page\.js\?v=/);
  assert.deepEqual(app._meta.ui.csp,{connectDomains:[],resourceDomains:[origin]});
  const images=result._meta.comparisonImages;
  assert.equal(images.length,2);
  assert.ok(images[0]!==images[1]);
  // The room envelope is unchanged, so the public renderer can independently
  // reproduce each side. Neither preview should show the newer 2100 mm pose.
  for (const [i,revisionId] of [from,to].entries()) {
    const preview=await call('render_room',{roomId,revisionId,cameraPreset:'isometric',frameRevisionId:from});
    assert.match(images[i],/^iVBORw0KGgo/);
    assert.ok(preview.structuredContent.data===images[i],`Preview ${i} should show ${revisionId}`);
    assert.ok(!JSON.stringify(diff).includes(images[i]));
  }
  const reverse=await call('compare_revisions',{from:to,to:from,roomId});
  assert.deepEqual(reverse._meta.comparisonScene,[scene[1],scene[0]]);
  assert.ok(reverse._meta.comparisonImages[0]===images[1] && reverse._meta.comparisonImages[1]===images[0]);
  assert.equal(store.listBranches()[0].headRevisionId,newest);
  assert.equal(writes(),before);
});
