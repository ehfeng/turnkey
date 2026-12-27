import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectDirectory} from '../server/project-directory.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = nodeDesignStorage(db);
  const open = provision => createProjectDirectory({...storage, provision});
  const regions = () => storage.sql.exec('SELECT * FROM home_regions ORDER BY home').map(row => ({...row}));
  return {...storage, db, open, regions};
}

test('older directory writes clear regions immediately, even without reopening the new directory', async t => {
  const {open, sql, transaction} = fixture(t);
  const dir = open(() => { throw Error('interrupted'); });
  const pending = async (slug, fields) => {
    await assert.rejects(dir.createHome('riley', {name:slug, slug, requestId:slug, ...fields}), {status:503});
    return sql.exec('SELECT id FROM homes WHERE slug=?', slug)[0].id;
  };
  const automatic = await pending('larch', {automaticRegion:'enam'});
  const selected = await pending('oak', {region:'oc'});
  await pending('oak', {region:'oc', requestId:'again'});
  const region = id => sql.exec('SELECT region FROM home_regions WHERE home=?', id)[0]?.region;

  // These writes use only the tables and columns known to the previous release.
  const activate = id => sql.exec('UPDATE homes SET ready=1 WHERE id=? AND ready=0 RETURNING id', id);
  assert.throws(() => transaction(() => {
    activate(automatic);
    assert.equal(region(automatic), null);
    throw Error('membership failed');
  }), /membership failed/);
  assert.equal(region(automatic), 'enam');
  activate(automatic);
  activate(selected);
  assert.equal(region(automatic), null);
  assert.equal(region(selected), 'oc');
  sql.exec("DELETE FROM home_claims WHERE request='again'");
  assert.equal(region(selected), 'oc');
  sql.exec("DELETE FROM home_claims WHERE subject='riley'");
  assert.equal(region(selected), null);
  sql.exec('DELETE FROM homes WHERE id=?', selected);
  assert.equal(region(selected), undefined);
});

test('upgrading a 0.65 directory clears signup and fallback hints on activation even after rollback', async t => {
  const {open,sql,transaction} = fixture(t);
  open();
  // Reproduce an existing installation with the three original triggers.
  sql.exec('DROP TRIGGER home_regions_clear_defaults');
  const directory = createProjectDirectory({sql,transaction,
    signupRegion:subject => subject === 'first' ? 'weur' : undefined,
    provision:() => {throw Error('unavailable');},
  });
  for (const [subject,placement,region] of [['first','signup','weur'],['second','fallback','wnam']]) {
    await assert.rejects(directory.createHome(subject,{name:'Elm',slug:subject,requestId:'key'}),{status:503});
    const [saved] = sql.exec('SELECT home,region FROM home_regions WHERE placement=?',placement);
    assert.equal(saved.region,region);
    sql.exec('UPDATE homes SET ready=1 WHERE id=? AND ready=0',saved.home);
    assert.equal(sql.exec('SELECT region FROM home_regions WHERE home=?',saved.home)[0].region,null);
  }
});

test('older starter checks reject pending regional claims until verified activation', async t => {
  const {open, sql} = fixture(t);
  const unavailable = () => { throw Error('interrupted'); };
  const attempts = [];
  const provision = ({id}, hint) => attempts.push({id, hint});
  for (const starter of [undefined, 'mallorn-house/fireside']) {
    const slug = starter ? 'oak' : 'pine';
    const input = {name:slug,slug,requestId:slug,region:'weur'};
    const retry = (fn, args = input) => open(fn).createHome('riley', args,
      starter ? {starter:{id:starter,provision:fn}} : {});
    await assert.rejects(retry(unavailable),{status:503});
    const [{id}] = sql.exec('SELECT id FROM homes WHERE slug=?',slug);
    // 0.64 compares this stored value with the requested starter before
    // calling the coordinator, for both original and replacement IDs.
    const stored = () => sql.exec('SELECT starter FROM home_starters WHERE home=?',id)[0]?.starter;
    assert.notEqual(stored(),starter);
    assert.notEqual(stored(),undefined);
    // An intermediate build could also write an unmarked claim after the
    // cleanup triggers were installed. The next retry must protect it again.
    if (starter) sql.exec('UPDATE home_starters SET starter=? WHERE home=?',starter,id);
    else sql.exec('DELETE FROM home_starters WHERE home=?',id);
    await assert.rejects(retry(unavailable),{status:503});
    assert.notEqual(stored(),starter);
    const project = await retry(provision,{...input, requestId:slug+'-retry'});
    assert.equal(project.id,id);
    assert.equal(stored(),starter);
    assert.deepEqual(await retry(provision),project);
    assert.deepEqual(attempts.splice(0),[{id,hint:'weur'}]);
  }
});

test('upgrading repairs stale rollback data atomically and preserves valid retries without repeated scans', t => {
  const {db, open, regions, sql} = fixture(t);
  db.exec(`
    CREATE TABLE homes (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
      branches TEXT NOT NULL, ready INTEGER NOT NULL);
    CREATE TABLE home_claims (subject TEXT NOT NULL, request TEXT NOT NULL, home TEXT NOT NULL, PRIMARY KEY(subject,request));
    CREATE TABLE home_regions (home TEXT PRIMARY KEY, region TEXT, placement TEXT NOT NULL);
    INSERT INTO homes VALUES ('a','A','ash','[]',0), ('b','B','birch','[]',1),
      ('c','C','cedar','[]',2), ('d','D','dogwood','[]',1), ('e','E','elm','[]',1);
    INSERT INTO home_claims VALUES ('riley','1','a'), ('riley','2','b'), ('riley','3','c'), ('riley','4','d');
    INSERT INTO home_regions VALUES ('a','oc','automatic'), ('b','apac','automatic'),
      ('c','weur','automatic'), ('d','enam','selected'), ('e','oc','selected'), ('gone','afr','selected');
    CREATE TRIGGER interrupt_repair BEFORE UPDATE ON home_regions BEGIN SELECT RAISE(ABORT, 'offline'); END;
  `);
  const before = regions();
  assert.throws(() => open(), /offline/);
  assert.deepEqual(regions(), before);
  db.exec('DROP TRIGGER interrupt_repair');
  open();
  assert.equal(sql.exec("SELECT count(*) AS n FROM home_starters WHERE home='a'")[0].n,1);
  assert.deepEqual(regions(), [
    {home:'a', region:'oc', placement:'automatic'},
    {home:'b', region:null, placement:'automatic'},
    {home:'c', region:null, placement:'automatic'},
    {home:'d', region:'enam', placement:'selected'},
    {home:'e', region:null, placement:'selected'},
  ]);
  const exec = t.mock.method(sql, 'exec');
  open();
  assert.ok(!exec.mock.calls.some(call => /^(UPDATE|DELETE FROM) home_regions/.test(call.arguments[0])));
});
