import assert from 'node:assert/strict';
import test from 'node:test';
import {renovationCalendar} from '../shared/renovation-calendar.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

const projectId = 'weir';
const path = '/api/projects/'+projectId+'/renovation';
const calendar = path+'/calendar/';
const feed = token => calendar+'schedule.ics?key='+token;
const unfold = text => text.replaceAll('\r\n ', '');

test('all-day events fold on UTF-8 boundaries, escape text and withhold contact details', () => {
  const title = 'Oak, stone; A\\B '+ '🪵山'.repeat(35);
  const task = {id:'slab', title, scheduledStart:'2028-02-27', finish:'2028-02-29', kind:'material',
    done:true, owner:'Private supplier', notes:'Private delivery address', dependsOn:['private-item']};
  const output = renovationCalendar(projectId,{version:4, schedule:{tasks:[task]}}, new Date('2028-02-29T13:14:15.999Z'));
  assert.ok(output.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
  assert.ok(output.endsWith('END:VEVENT\r\nEND:VCALENDAR\r\n'));
  assert.match(output,/\r\n /);
  for (const line of output.split('\r\n')) {
    assert.doesNotMatch(line,/[\r\n]/);
    assert.ok(Buffer.byteLength(line) <= 75);
    assert.equal(Buffer.from(line).toString(), line);
  }
  const lines = unfold(output).split('\r\n');
  for (const expected of [
    'DTSTAMP:20280229T131415Z', 'DTSTART;VALUE=DATE:20280227', 'DTEND;VALUE=DATE:20280301',
    'CATEGORIES:MATERIAL', 'SEQUENCE:4', 'SUMMARY:✓ Oak\\, stone\\; A\\\\B '+'🪵山'.repeat(35),
  ]) assert.ok(lines.includes(expected),expected);
  assert.doesNotMatch(unfold(output),/private/i);
});

async function fixture(t) {
  const app = homeApp(t);
  const members = [{subject:'sasha',role:'owner'},{subject:'fran',role:'admin'},{subject:'casey',role:'reviewer'}];
  for (const id of [projectId,'basin']) {
    const project = {id, name:id, slug:id, publicBranches:['main']};
    app.directory.registerHome({...project, members});
    app.env.PROJECTS.get(app.env.PROJECTS.idFromName(id)).provisionProject(project);
  }
  const owner = await app.login('sasha'), admin = await app.login('fran');
  function post(route, Cookie, body={}, overrides={}) {
    return app.request(route,{method:'POST',headers:{Cookie,Origin:origin,'Content-Type':'application/json',...overrides},
      body:JSON.stringify(body)});
  }
  async function create() {
    const response = await post(calendar+'create',admin);
    assert.equal(response.status,200);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    const {active,token} = await response.json();
    assert.equal(active,true);
    assert.match(token,/^[0-9a-f]{64}$/);
    return token;
  }
  const status = () => app.request(calendar+'status',{headers:{Cookie:owner}}).then(response=>response.json());
  return {...app, owner, admin, post, create, status};
}

test('an opt-in subscription tracks the latest plan across restarts and preserves event identity', async t => {
  const {request,restart,owner,create,status,post,storage} = await fixture(t);
  assert.deepEqual(await status(),{active:false});
  const key = await create();
  assert.deepEqual(await status(),{active:true});
  const [row] = storage(projectId).sql.exec('SELECT * FROM project_calendar');
  assert.ok(!JSON.stringify(row).includes(key));
  const conflict = await post(calendar+'create',owner);
  assert.equal(conflict.status,409);
  assert.deepEqual(await conflict.json(),{active:true});
  const empty = await request(feed(key));
  assert.equal(empty.status,200);
  assert.doesNotMatch(await empty.text(),/BEGIN:VEVENT/);
  async function save(expectedVersion, days) {
    const tasks = [
      {id:'consent',kind:'permit',title:'Permit review',start:'2096-12-30',days},
      {id:'trim',kind:'work',title:'Install trim',start:'2096-12-30',days:1,dependsOn:['consent'],owner:'Private builder'},
    ];
    const result = await post(path,owner,{expectedVersion,operationId:'save-'+expectedVersion,tasks});
    assert.equal(result.status,200);
    assert.ok(!(await result.text()).includes(key));
  }
  await save(0,2);
  restart(projectId);
  const head = await request(feed(key),{method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
  assert.match(head.headers.get('Content-Type'),/^text\/calendar/);
  const first = await request(feed(key));
  assert.equal(first.status,200);
  assert.match(first.headers.get('Cache-Control'),/no-store/);
  assert.equal(first.headers.get('Referrer-Policy'),'no-referrer');
  assert.equal(first.headers.get('X-Content-Type-Options'),'nosniff');
  const before = unfold(await first.text());
  assert.doesNotMatch(before,/fran|Private builder/);
  assert.ok(!before.includes(key));
  assert.match(before,/SEQUENCE:1\r\n/);
  assert.match(before,/DTSTART;VALUE=DATE:20970101\r\nDTEND;VALUE=DATE:20970102/);
  await save(1,5);
  const after = unfold(await (await request(feed(key))).text());
  assert.match(after,/SEQUENCE:2\r\n/);
  assert.match(after,/DTSTART;VALUE=DATE:20970104\r\nDTEND;VALUE=DATE:20970105/);
  const ids = value => value.match(/^UID:.*$/gm);
  assert.equal(new Set(ids(before)).size,2);
  assert.deepEqual(ids(after),ids(before));
});

test('only editors can manage a feed, and a valid link is required even on a public home', async t => {
  const {request,owner,login,create,post,env,directory} = await fixture(t);
  for (const Cookie of ['',await login('casey'),await login('other')]) {
    assert.equal((await request(calendar+'status',{headers:{Cookie}})).status,404);
    assert.equal((await post(calendar+'create',Cookie)).status,404);
    assert.equal((await post(calendar+'revoke',Cookie)).status,404);
  }
  for (const action of ['create','revoke']) {
    assert.equal((await request(calendar+action,{headers:{Cookie:owner}})).status,404);
    assert.equal((await post(calendar+action,owner,{},{Origin:'https://other.example'})).status,404);
    assert.equal((await post(calendar+action,owner,{},{'Content-Type':'text/plain'})).status,404);
  }
  const key = await create();
  for (const bad of [calendar+'schedule.ics',feed(''),feed('invalid'),feed('0'.repeat(64)),feed(key).replace(projectId,'basin')]) {
    const response = await request(bad,{headers:{Cookie:owner}});
    assert.equal(response.status,404);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
  }
  assert.equal((await post(feed(key),owner)).status,404);
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  assert.equal((await coordinator.productionCalendar('revoke','casey')).status,403);
  assert.equal((await request(feed(key))).status,200);
  directory.revoke('fran',projectId);
  assert.equal((await request(feed(key))).status,404);
  assert.equal((await coordinator.productionCalendar('create','fran')).status,403);
});

test('revoking a feed invalidates the old URL even after a new subscription is created', async t => {
  const {request,post,owner,create,status} = await fixture(t);
  const original = await create();
  assert.deepEqual(await (await post(calendar+'revoke',owner)).json(),{active:false});
  assert.deepEqual(await status(),{active:false});
  assert.equal((await request(feed(original))).status,404);
  const replacement = await create();
  assert.notEqual(replacement,original);
  assert.equal((await request(feed(original))).status,404);
  assert.equal((await request(feed(replacement))).status,200);
});

test('a revoke during the creator membership lookup stops an in-flight subscription read', async t => {
  const {directory,request,post,owner,create} = await fixture(t);
  const token = await create();
  const membership = directory.membership.bind(directory);
  const lookup = Promise.withResolvers(), resume = Promise.withResolvers();
  t.mock.method(directory,'membership',(subject,id) => {
    if (subject !== 'fran') return membership(subject,id);
    lookup.resolve();
    return resume.promise;
  });
  const pending = request(feed(token));
  await lookup.promise;
  assert.equal((await post(calendar+'revoke',owner)).status,200);
  resume.resolve(membership('fran',projectId));
  assert.equal((await pending).status,404);
});
