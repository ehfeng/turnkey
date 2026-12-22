import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

test('account and project connectors expose the same model tools while enforcing live grants', async t => {
  const {directory,request,login,settle} = homeApp(t);
  const cookie = await login('maya');
  const {id:projectId} = (await directory.changeHome('maya','create',{name:'Annex',slug:'annex',requestId:'annex'})).project;
  const payload = (name,args) => ({name,arguments:{projectId,...args}});
  async function call(rpc,name,args) {
    const response = await rpc('tools/call',payload(name,args));
    assert.equal(response.status,200);
    const {result} = await response.json();
    assert.equal(result.isError,false,JSON.stringify(result.structuredContent.error));
    return result.structuredContent;
  }
  const roomId='loom', levelId='gallery';
  const editor = await connectRpc(request,cookie);
  const image = await call(editor,'upload_project_image',{imageBase64:pngBase64});
  const {revisionId} = await call(editor,'initialize_project',setupArguments(image.id,{roomId,levelId}));
  await settle();
  const query = {revisionId,roomId,levelId,type:'wall'};
  const readers = [];
  for (const path of ['/mcp','/api/projects/'+projectId+'/mcp']) {
    const reader = await connectRpc(request,cookie,path,'turnkey:read');
    readers.push(reader);
    const {tools} = (await (await reader('tools/list')).json()).result;
    const catalog = new Map(tools.map(tool=>[tool.name,tool]));
    const index = await call(reader,'get_model_documentation',{});
    for (const name of ['find_model_objects','measure_geometry','render_room','upload_project_image']) {
      const tool=catalog.get(name);
      assert.ok(index.tools.some(t=>t.name===name));
      assert.equal(tool.inputSchema.properties.projectId.const,path==='/mcp'?undefined:projectId);
      assert.deepEqual(tool.securitySchemes[0].scopes,name==='upload_project_image'?['turnkey:read','turnkey:write']:['turnkey:read']);
    }
    assert.equal(catalog.has('search_working_files'),false,'native homes lack a source repository');
    assert.deepEqual(catalog.get('upload_project_image')._meta['openai/fileParams'],['file']);
    assert.equal((await reader('tools/call',payload('upload_project_image',{imageBase64:pngBase64}))).status,403);
    assert.match((await call(reader,'get_model_documentation',{topic:'rooms'})).text,/frameRevisionId/);
    assert.match((await call(reader,'get_model_documentation',{topic:'measurements'})).text,/measure_geometry/);
    assert.match((await call(reader,'get_model_documentation',{topic:'images'})).text,/upload_project_image/);
    const {items} = await call(reader,'find_model_objects',query);
    assert.equal(items.length,4);
    const {id} = items.find(wall=>wall.lengthMm===4000);
    const area = await call(reader,'measure_geometry',{revisionId,unit:'m',targets:[{id,type:'wall'}]});
    assert.equal(area.totalArea,10.4);
    const camera = catalog.get('render_room').inputSchema.properties;
    assert.ok(camera.cameraPreset.enum.includes('isometric-reverse') && camera.frameRevisionId);
    const view = await call(reader,'render_room',{revisionId,roomId,cameraPreset:'isometric-reverse',frameRevisionId:revisionId});
    assert.equal(view.frameRevisionId,revisionId);
    assert.equal(view.mimeType,'image/png');
  }
  directory.revoke('maya',projectId);
  const search = payload('find_model_objects',query);
  const account = await (await readers[0]('tools/call',search)).json();
  assert.equal(account.result.structuredContent.error.code,'project_not_found');
  assert.ok([401,403].includes((await readers[1]('tools/call',search)).status));
});
