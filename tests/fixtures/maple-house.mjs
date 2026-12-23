import assert from 'node:assert/strict';
import {seedMapleHouse} from '../../server/maple-house.mjs';
import {isReviewerHomeId} from '../../shared/reviewer.mjs';

async function call(rpc, name, args = {}) {
  const response = await rpc('tools/call', {name, arguments:args});
  if (!response.ok) throw Error(name + ' failed with HTTP ' + response.status);
  const {result} = await response.json();
  if (result?.isError !== false || !result.structuredContent) {
    // Never echo server data, credentials or account details in operator logs.
    const reason = result?.structuredContent?.error?.code === 'slug_unavailable' ? ' (slug unavailable)' : '';
    throw Error(name + ' failed' + reason);
  }
  return result.structuredContent;
}

// Setup has no revision message. Save two edits afterward so the history
// example exercises its two-item limit and returns two distinct notes.
export async function mapleHouse(rpc, slug = 'maple') {
  const {homes} = await call(rpc, 'list_homes', {includeArchived:true});
  if (!Array.isArray(homes) || homes.length) throw Error('A dedicated empty account is required, including archived homes.');
  const {projectId} = await call(rpc, 'create_home', {name:'Maple House', slug, requestId:crypto.randomUUID()});
  const {homes:created} = await call(rpc, 'list_homes', {includeArchived:true});
  const home = created?.[0];
  if (!projectId || created?.length !== 1 || home.projectId !== projectId || home.slug !== slug ||
      home.name !== 'Maple House' || home.role !== 'owner' || home.status !== 'active' || !home.managed)
    throw Error('Could not verify ownership of the new Maple House.');
  const {branches} = await call(rpc, 'list_branches', {projectId});
  if (!Array.isArray(branches) || branches.length) throw Error('Expected a new home with no branches.');
  return seedMapleHouse(projectId, (name,args) => call(rpc,name,args));
}

export async function verifyMapleHouse(rpc, origin, slug, {reviewer = false} = {}) {
  const {tools} = (await (await rpc('tools/list')).json()).result;
  const catalog = new Map(tools.map(tool => [tool.name,tool.annotations]));
  for (const tool of tools) {
    for (const key of ['readOnlyHint','destructiveHint','openWorldHint'])
      assert.equal(typeof tool.annotations?.[key], 'boolean', tool.name + '.' + key);
  }
  const read = (name, args) => {
    assert.equal(catalog.get(name)?.readOnlyHint, true, name);
    return call(rpc, name, args);
  };

  const {homes} = await read('list_homes');
  const {projectId} = homes[0];
  assert.ok(projectId);
  if (reviewer) assert.ok(isReviewerHomeId(projectId));
  const url = origin + (reviewer ? '/auth/reviewer/home' : '/'+slug);
  assert.deepEqual(homes, [{projectId, name:'Maple House', slug, url}]);
  const {branches} = await read('list_branches', {projectId, includeAccess:true});
  const main = branches.find(branch => branch.name === 'main');
  assert.equal(main.canEdit, !reviewer);
  assert.ok(main.headRevisionId);

  const revision = {projectId, revisionId:main.headRevisionId};
  const {items:levels} = await read('find_model_objects', {...revision, type:'level'});
  const {items:rooms} = await read('find_model_objects', {...revision, type:'room'});
  const floor = room => levels.find(level => level.id === room.levelId).name;
  assert.deepEqual(rooms.map(room => [floor(room),room.name]).sort(), [['Entry','Reading nook'],['Entry','Study']]);

  const targets = rooms.map(({id}) => ({type:'room', id, faces:['floor']}));
  const measurement = await read('measure_geometry', {...revision, unit:'m', targets});
  assert.equal(measurement.areaUnit, 'm²');
  assert.equal(measurement.totalArea, 18);
  assert.deepEqual(Object.fromEntries(measurement.items.map(item => [item.id,item.surfaces[0].area])),
    {'maple-study':12,'maple-nook':6});

  const {revisions} = await read('list_project_history', {projectId, head:main.headRevisionId, limit:2});
  assert.equal(revisions[0].id, main.headRevisionId);
  assert.deepEqual(revisions.map(row => row.message), ['Add a study window','Add a reading nook']);
  for (const {createdAt} of revisions) assert.ok(Number.isFinite(Date.parse(createdAt)));
  return {catalog, projectId, head:main.headRevisionId, previous:revisions[1].id};
}
