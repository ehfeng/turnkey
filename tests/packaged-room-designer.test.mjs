// Copy beside node_modules in a clean install of the packed archive.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from 'turnkey/design-plugin';
import {createProjectService} from 'turnkey/project-api';
import {handleProjectMcpRequest} from 'turnkey/project-mcp';
import {createProjectStore} from 'turnkey/project-store';
import {createRoomDesigner} from 'turnkey/room-designer';

test('packaged room designer discovers, previews and saves a native finish and fitted furniture', async t => {
  const projectId = 'letterpress', branch = 'main', roomId = 'reading-room', levelId = 'gallery';
  const actor = {id:'printer'}, wallId = 'window-wall';
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({projectId, ...nodeDesignStorage(db)});
  const polygonMm = [[0,0],[4000,0],[4000,3000],[0,3000]];
  const window = {id:'sash', wallId, kind:'window', offsetMm:1200, widthMm:1000, sillMm:850, heightMm:1100};
  const piece = (id, assetRevision, xMm) => ({id, assetRevision, roomId, xMm, yMm:1800, zMm:0, yawDeg:0});
  const {revisionId:base} = store.initializeProject({actor, branch, operationId:'survey', state:{
    model:{
      schemaVersion:1, placementValidationVersion:1,
      levels:[{id:levelId, name:'Gallery', elevationMm:0}],
      rooms:[{id:roomId, name:'Reading room', levelId, originMm:[0,0], polygonMm}],
      walls:polygonMm.map((startMm,i) => ({
        id:i === 0 ? wallId : 'wall-'+i, roomIds:[roomId], startMm, endMm:polygonMm[(i+1)%4],
        heightMm:2600, thicknessMm:120, finishId:i === 2 ? 'indigo' : 'paper',
      })),
      openings:[window],
      finishes:[{id:'paper',color:'#efe9d8'},{id:'indigo',color:'#414b74'}],
    },
    catalog:{assets:[
      ['bench','Bench',1000], ['shelf','Shelf',400], ['small','Side table',400],
      ['medium','Side table',500], ['large','Side table',600],
    ].map(([id,name,widthMm]) => ({
      id, name, widthMm, depthMm:400, heightMm:500,
      placementEnvelope:{support:'floor',minMm:[-widthMm/2,-200,0],maxMm:[widthMm/2,200,500]},
    }))},
    design:{schemaVersion:1, geometryRevision:'survey', instances:[piece('seat','bench',1000),piece('books','shelf',2500)]},
    boards:{}, viewer:{},
  }});
  const head = () => store.listBranches().find(row => row.name === branch).headRevisionId;
  const service = createProjectService({store, authorize:() => ({actor})});
  async function rpc(method, params = {}) {
    const response = await handleProjectMcpRequest(new Request('https://letterpress.example/mcp',{
      method:'POST', headers:{'content-type':'application/json', accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method, params}),
    }), service);
    assert.equal(response.status, 200);
    const {result,error} = await response.json();
    assert.equal(error, undefined);
    assert.ok(!result.isError, result.content?.[0]?.text);
    return result;
  }
  const call = async (name,args) => (await rpc('tools/call',{name,arguments:{projectId,...args}})).structuredContent;
  const {tools} = await rpc('tools/list');
  for (const name of ['evaluate_project_edits','apply_project_edits']) {
    const {inputSchema} = tools.find(tool => tool.name === name);
    const operation = inputSchema.properties.edits.items.oneOf.find(row => row.properties.type.const === 'set_wall_finish');
    assert.deepEqual(operation.required, ['type','id','finishId']);
  }
  const doc = await call('get_model_documentation',{topic:'walls',revisionId:base});
  assert.match(doc.text, /set_wall_finish/);
  const context = await call('get_room_context',{revisionId:base,roomId});
  assert.deepEqual(context.openings, [window]);
  assert.deepEqual(context.finishes.map(finish => finish.id).sort(), ['indigo','paper']);
  const revision = revisionId => call('get_project_revision',{revisionId});
  const initialState = (await revision(base)).state;

  const designer = createRoomDesigner(call, () => ({
    projectId, branch, roomId, revisionId:head(), actor:actor.id, canEdit:true, live:true,
    accessVersion:'access-1', decisionVersion:'decision-1',
  }));
  const preview = await designer.prepare();
  const viewed = await preview.submit({preview:{paint:{wall:wallId,finish:'indigo'}}});
  assert.equal(viewed.receipt.mode, 'preview');
  assert.deepEqual(viewed.edits, [{type:'set_wall_finish',id:wallId,finishId:'indigo'}]);
  assert.equal(head(), base);
  const approval = await designer.prepare({operationId:'approve-indigo',previous:preview});
  const painted = await approval.submit({accept:true});
  assert.equal(painted.receipt.mode, 'saved');
  assert.deepEqual(painted.edits, viewed.edits);
  assert.equal(head(), painted.revisionId);
  const expected = structuredClone(initialState);
  expected.model.walls.find(wall => wall.id === wallId).finishId = 'indigo';
  assert.deepEqual((await revision(head())).state, expected);

  const insert = await designer.prepare({operationId:'add-table',previous:approval});
  const furnished = await insert.submit({save:{insert:{
    widest:'Side table', after:'seat', gapMm:100, before:'books', minEndGapMm:150,
  }}});
  assert.equal(furnished.receipt.mode, 'saved');
  assert.equal(head(), furnished.revisionId);
  const [table] = furnished.receipt.changes;
  assert.deepEqual(table, {id:table.id,asset:'medium',widthMm:500,xMm:1850,yMm:1800});
  expected.design.instances.push(piece(table.id,'medium',1850));
  assert.deepEqual((await revision(head())).state, expected);
});
