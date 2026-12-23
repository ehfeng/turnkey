import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {serveReviewerCopy} from '../server/reviewer-copy.mjs';

function sample(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const {sql,transaction} = nodeDesignStorage(db);
  const storage = {sql,transactionSync:transaction};
  const projectId = 'turnkey-reviewer-copy-'+crypto.randomUUID();
  const actorId = 'turnkey:reviewer:'+crypto.randomUUID();
  async function rpc(method,params) {
    const request = new Request('https://homes.example/mcp',{method:'POST',headers:{
      'Content-Type':'application/json',Accept:'application/json, text/event-stream',
    },body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const response = await serveReviewerCopy(request,{storage,projectId,actorId});
    const {error,result} = await response.json();
    if (error) throw Object.assign(Error(error.message),{code:error.data.code,status:response.status});
    if (result.isError) throw Object.assign(Error(result.content[0].text),result.structuredContent.error);
    return result.structuredContent ?? result;
  }
  const call = (name,args={})=>rpc('tools/call',{name,arguments:{projectId,...args}});
  const main = async ()=>(await call('list_branches',{includeAccess:true})).branches.find(b=>b.name==='main');
  return {sql,call,main,tools:async ()=>(await rpc('tools/list')).tools};
}

const branch = head=>({name:'alternative',fromRevisionId:head,operationId:'fork'});
const change = head=>({branch:'alternative',baseRevisionId:head,operationId:'raise',
  edits:[{type:'edit_opening',id:'maple-window',sillMm:900}]});

test('concurrent reads share a single complete sample and expose the original measurements and two notes',async t=>{
  const {main,call,sql} = sample(t);
  const [first,second] = await Promise.all([main(),main()]);
  assert.deepEqual(first,second);
  assert.equal(first.canEdit,false);
  const revisionId = first.headRevisionId;
  assert.deepEqual((await call('list_project_history',{head:revisionId})).revisions.map(r=>r.message),
    ['Add a study window','Add a reading nook','']);
  const {items} = await call('find_model_objects',{revisionId,type:'room'});
  assert.deepEqual(items.map(r=>r.name).sort(),['Reading nook','Study']);
  const targets = items.map(({id})=>({type:'room',id,faces:['floor']}));
  assert.equal((await call('measure_geometry',{revisionId,targets,unit:'m'})).totalArea,18);
  const {state} = await call('get_project_revision',{revisionId});
  assert.deepEqual(state.boards,{});
  assert.equal(state.model.openings[0].id,'maple-window');
  assert.equal(sql.exec('SELECT count(*) AS n FROM project_operations')[0].n,3);
});

test('an interrupted setup cannot leave a partial main branch',async t=>{
  const {main,sql} = sample(t);
  const original = sql.exec;
  let additions = 0;
  sql.exec = (q,...params)=>{
    if (q.startsWith('INSERT INTO project_revisions') && ++additions===2) throw Error('Interrupted setup');
    return original(q,...params);
  };
  await assert.rejects(main(),/Interrupted setup/);
  assert.deepEqual(sql.exec('SELECT * FROM project_branches'),[]);
  assert.ok((await main()).headRevisionId);
  assert.equal(sql.exec('SELECT count(*) AS n FROM project_revisions')[0].n,3);
});

test('the sample catalog and documentation authorize only two writes, both off main',async t=>{
  const {main,call,tools} = sample(t);
  const head = (await main()).headRevisionId;
  const catalog = await tools();
  assert.deepEqual(catalog.filter(t=>!t.annotations.readOnlyHint).map(t=>t.name).sort(),['apply_project_edits','create_branch']);
  const docs = await call('get_model_documentation',{revisionId:head});
  assert.match(docs.introduction,/Main is read-only/);
  assert.deepEqual(docs.tools,catalog.map(({name,description})=>({name,description})));
  assert.equal(docs.editPath,'typed');
  for (const topic of docs.topics) {
    const doc = await call('get_model_documentation',{topic});
    assert.equal(doc.topic,topic);
    assert.equal(doc.schemaUrl,undefined);
    assert.doesNotMatch(doc.text,/commit_merge|edit_working_files|upload_project_image|add_measurement/);
  }
  for (const {name,inputSchema} of catalog) {
    const schema = await call('get_model_documentation',{topic:'tool/'+name});
    assert.deepEqual(schema.inputSchema,inputSchema);
  }
  for (const name of ['initialize_project','save_pins','upload_project_image','edit_opening','delete_branch',
    'commit_merge','prepare_merge','revert_revision','create_design_checkpoint','open_working_copy','publish_design']) {
    await assert.rejects(call(name),{code:'unsupported_tool'});
    await assert.rejects(call('get_model_documentation',{topic:'tool/'+name}),{code:'unknown_topic'});
  }
  await assert.rejects(call('get_model_documentation',{topic:'merges'}),{code:'unknown_topic'});
  await assert.rejects(call('list_branches',{projectId:'other'}),{code:'project_not_found'});
  await assert.rejects(call('apply_project_edits',{...change(head),branch:'main'}),{code:'protected_branch',status:403});
  await assert.rejects(call('create_branch',{...branch(head),name:'main'}),{code:'protected_branch',status:403});
  await assert.rejects(call('create_branch',{...branch(head),actor:{id:'turnkey:reviewer-seed'}}),{code:'invalid_arguments'});
  await call('create_branch',branch(head));
  await assert.rejects(call('apply_project_edits',{...change(head),edits:[{type:'record_permit'}]}),{code:'unsupported_edit'});
  const receipt = await call('apply_project_edits',change(head));
  assert.deepEqual(await call('apply_project_edits',change(head)),receipt);
  await assert.rejects(call('create_branch',{...branch(receipt.revisionId),name:'other',operationId:'again'}),{code:'protected_branch'});
  const context = await call('get_room_context',{roomId:'maple-study',revisionId:receipt.revisionId});
  assert.equal(context.openings[0].sillMm,900);
  const furnished = await call('apply_project_edits',{branch:'alternative',baseRevisionId:receipt.revisionId,operationId:'place',
    edits:[{type:'add_catalog_asset',id:'chair',name:'Chair',widthMm:500,depthMm:400,heightMm:900},
      {type:'place_furniture',instance:{id:'seat',assetRevision:'chair',roomId:'maple-study',xMm:1500,yMm:1200,zMm:0,yawDeg:0}}]});
  const room = {roomId:'maple-study',revisionId:furnished.revisionId};
  assert.equal((await call('get_room_context',room)).furniture[0].id,'seat');
  assert.equal((await call('render_room',room)).mimeType,'image/png');
  assert.equal((await main()).headRevisionId,head);
});

test('a sample bounds batch sizes, stored writes and total operations while preserving receipts',async t=>{
  const {main,call} = sample(t);
  const head = (await main()).headRevisionId;
  const {capabilities:{maxWrites,maxEdits}} = await call('get_model_documentation');
  await call('create_branch',branch(head));
  await assert.rejects(call('apply_project_edits',{...change(head),edits:Array(maxEdits+1).fill(change(head).edits[0])}),{code:'invalid_edit'});
  await assert.rejects(call('apply_project_edits',{...change(head),message:'界'.repeat(3000)}),{code:'request_too_large'});
  const accepted = await call('apply_project_edits',change(head));
  for (let i=2;i<maxWrites;i++) await call('create_branch',{...branch(head),name:'copy-'+i,operationId:'fork-'+i});
  await assert.rejects(call('create_branch',{...branch(head),name:'last',operationId:'last'}),{code:'sample_limit'});
  await assert.rejects(call('apply_project_edits',{...change(head),operationId:'last'}),{code:'sample_limit'});
  assert.deepEqual(await call('apply_project_edits',change(head)),accepted);
  await assert.rejects(call('apply_project_edits',{...change(head),message:'different'}),{code:'operation_reused'});
});
