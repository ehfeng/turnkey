import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const actor = {id:'site-manager'};
const group = {jurisdiction:'island-city',permitType:'addition',pathway:'standard'};
const caseId = 'private-annex';
const now = '2030-06-01T00:00:00Z';
const enable = {enabled:true,version:1};
const submitted = {kind:'submitted',occurredOn:'2030-02-28',source:'contractor'};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = nodeDesignStorage(db);
  const open = (projectId='annex') => createProjectStore({...storage,projectId,now:()=>now});
  const store = open();
  const {state} = setupArguments('survey',{roomId:'loft-bedroom',levelId:'attic'});
  const {revisionId} = store.initializeProject({actor,operationId:'model',state:{...state,boards:{},viewer:{}}});
  const tasks = [
    {id:'gate',title:'Check permit',kind:'permit',start:'2030-03-01',days:5},
    {id:'hatch',title:'Install hatch',kind:'work',start:'2030-03-01',days:2,dependsOn:['gate']},
  ];
  store.saveRenovation({actor,operationId:'plan',expectedVersion:0,tasks});
  const permit = {...group,revisionId,taskId:'gate'};
  const start = {actor,operationId:'apply',caseId,expectedVersion:0,permit,event:submitted};
  function record(expectedVersion,kind,occurredOn,fields={}) {
    return store.recordPermitEvent({caseId,actor,operationId:'event-'+expectedVersion,expectedVersion,
      ...(!expectedVersion && {permit}),event:{kind,occurredOn,source:'agency',...fields}});
  }
  return {db,open,store,start,permit,record};
}

test('an independent case logs authenticated reports, with frozen receipts and optimistic writes', t => {
  const {store,open,start,record,permit} = fixture(t);
  const before = store.getRenovation(), branches = store.listBranches();
  const receipt = store.recordPermitEvent(start);
  assert.deepEqual(receipt,{caseId,status:'submitted',version:1,firstResponse:null,
    event:{...submitted,id:receipt.event.id,recordedAt:now,actorId:actor.id}});
  const next = record(1,'intake_accepted','2030-03-02',{note:'Private file 4105'});
  assert.deepEqual(next.firstResponse,{days:0,observed:false});
  const peer = open();
  assert.deepEqual(peer.recordPermitEvent(start),receipt);
  assert.throws(()=>peer.recordPermitEvent({...start,actor:{id:'other'}}),{code:'operation_reused'});
  assert.throws(()=>peer.recordPermitEvent({...start,operationId:'stale'}),{code:'stale_permit_version'});
  const summary = {caseId,permit,version:2,status:'intake_accepted',firstResponse:next.firstResponse};
  assert.deepEqual(peer.listPermitCases(),[summary]);
  assert.deepEqual(peer.getPermitCase(caseId),{...summary,events:[receipt.event,next.event]});
  assert.deepEqual(store.listBranches(),branches);
  assert.deepEqual(store.getRenovation(),before);
  const changes = store.events().events.filter(event=>event.type==='project.permit_event_recorded');
  assert.deepEqual(changes.map(event=>event.version),[1,2]);
  assert.ok(!JSON.stringify(changes).includes('4105'));
  // Removing the linked task later does not invalidate a past filing.
  store.saveRenovation({actor,operationId:'reset-plan',expectedVersion:1,tasks:[]});
  assert.deepEqual(record(2,'approved','2030-03-07').firstResponse,{days:5,observed:true});
});

test('corrections replay in place, including after later review cycles, and preserve history', t => {
  const {store,record} = fixture(t);
  store.setPermitSharing(enable);
  const intake = record(0,'intake_accepted','2030-03-02');
  const waiting = record(1,'still_waiting','2030-03-04');
  assert.equal(waiting.status,'intake_accepted');
  assert.deepEqual(waiting.firstResponse,{days:2,observed:false});
  const reply = record(2,'corrections_requested','2030-03-07');
  record(3,'resubmitted','2030-03-09');
  record(4,'intake_accepted','2030-03-10');
  record(5,'corrections_requested','2030-03-18');
  record(6,'resubmitted','2030-03-30');
  record(7,'approved','2030-04-01');
  assert.deepEqual(record(8,'issued','2030-04-12').firstResponse,{days:5,observed:true});
  const replace = {corrects:reply.event.id};
  assert.throws(()=>record(9,'approved','2030-03-06',replace),/resubmitted after approved/);
  assert.throws(()=>record(9,'corrections_requested','2030-03-10',replace),/chronological/);
  assert.throws(()=>record(9,'issued','2030-04-13'),/after issued/);
  const corrected = record(9,'corrections_requested','2030-03-06',replace);
  assert.equal(corrected.status,'issued');
  assert.deepEqual(corrected.firstResponse,{days:4,observed:true});
  assert.throws(()=>record(10,'corrections_requested','2030-03-05',replace),/unsuperseded/);
  const again = record(10,'corrections_requested','2030-03-05',{corrects:corrected.event.id});
  const {events} = store.getPermitCase(caseId);
  assert.equal(events.length,11);
  assert.equal(events[2].supersededBy,corrected.event.id);
  assert.equal(events[9].supersededBy,again.event.id);
  assert.deepEqual(store.pendingPermitContributions().map(c=>c.outcome),[{...group,days:3,observed:true}]);
  // Correcting intake back to submission invalidates that first measurement.
  // The second cycle must not appear as an initial agency response instead.
  const revoked = record(11,'submitted','2030-03-02',{corrects:intake.event.id});
  assert.equal(revoked.firstResponse,null);
  assert.deepEqual(store.pendingPermitContributions().map(c=>c.outcome),[null]);
});

test('only confirmed waits count, withdrawal censors, and same-day responses are measured', t => {
  const {store,start,record} = fixture(t);
  store.recordPermitEvent(start);
  assert.equal(record(1,'still_waiting','2030-03-08').firstResponse,null);
  record(2,'intake_accepted','2030-03-10');
  const withdrawn = record(3,'withdrawn','2030-03-18');
  assert.deepEqual(withdrawn.firstResponse,{days:8,observed:false});
  assert.throws(()=>record(4,'approved','2030-03-19'),/after withdrawn/);
  const issued = record(4,'issued','2030-03-10',{corrects:withdrawn.event.id});
  assert.deepEqual(issued.firstResponse,{days:0,observed:true});
});

test('only opted-in, eligible, minimal contributions survive reopening, concurrent edits and stale acks', t => {
  const {store,start,record,open} = fixture(t);
  assert.deepEqual(store.setPermitSharing({enabled:false,version:0}),{enabled:false,version:0});
  store.recordPermitEvent({...start,caseId:'unaccepted'});
  record(0,'intake_accepted','2030-03-02',{note:'Private drawing 18'});
  record(1,'still_waiting','2030-03-12');
  assert.deepEqual(store.pendingPermitContributions(),[]);
  store.setPermitSharing(enable);
  const peer = open();
  const [row] = peer.pendingPermitContributions();
  assert.match(row.contributionId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(peer.pendingPermitContributions(),[{consentVersion:1,contributionId:row.contributionId,version:2,
    outcome:{...group,days:10,observed:false}}]);
  record(2,'approved','2030-03-18');
  peer.acknowledgePermitContribution(row);
  const latest = {...row,version:3,outcome:{...group,days:16,observed:true}};
  assert.deepEqual(store.pendingPermitContributions(),[latest]);
  const disable = {enabled:false,version:2};
  store.setPermitSharing(disable);
  assert.deepEqual(peer.setPermitSharing(enable),disable);
  assert.deepEqual(peer.pendingPermitContributions(),[]);
  peer.setPermitSharing({enabled:true,version:3});
  store.acknowledgePermitContribution(latest);
  const backfill = {...latest,consentVersion:3};
  assert.deepEqual(store.pendingPermitContributions(),[backfill]);
  store.acknowledgePermitContribution(backfill);
  store.setPermitSharing({enabled:true,version:3});
  assert.deepEqual(peer.pendingPermitContributions(),[]);
  assert.equal(peer.getPermitCase(caseId).events[0].note,'Private drawing 18');
});

test('pending work is ordered, bounded, and isolated by project, including when IDs match', t => {
  const {store,open,start} = fixture(t);
  const other = open('other-home');
  store.setPermitSharing(enable);
  const input = {...start,permit:group,event:{...submitted,kind:'intake_accepted'}};
  const {event} = store.recordPermitEvent(input);
  store.recordPermitEvent({...input,caseId:'a-second',operationId:'another'});
  assert.deepEqual(other.listPermitCases(),[]);
  assert.throws(()=>other.getPermitCase(caseId),{code:'not_found'});
  assert.throws(()=>other.recordPermitEvent({...input,event:{...input.event,corrects:event.id}}),/unsuperseded/);
  other.recordPermitEvent(input);
  assert.deepEqual(other.pendingPermitContributions(),[]);
  other.setPermitSharing(enable);
  const batch = store.pendingPermitContributions();
  assert.equal(batch.length,2);
  assert.deepEqual(store.pendingPermitContributions(1),[batch[0]]);
  assert.throws(()=>store.pendingPermitContributions(101),/1–100/);
  const [otherRow] = other.pendingPermitContributions();
  assert.notEqual(otherRow.contributionId,batch[0].contributionId);
  store.acknowledgePermitContribution(batch[0]);
  assert.deepEqual(store.pendingPermitContributions(),[batch[1]]);
  other.setPermitSharing({enabled:false,version:2});
  assert.deepEqual(store.pendingPermitContributions(),[batch[1]]);
});

test('invalid dates, identifiers, links, sources and forged report fields leave no operation or event', t => {
  const {store,start,permit} = fixture(t);
  const bad = fields => assert.throws(()=>store.recordPermitEvent({...start,...fields}),{code:'invalid_permit'});
  for (const patch of [{kind:'issued'},{kind:'planned'},{source:'estimate'},{note:'a'.repeat(2001)},{note:'\0'},
    {actorId:'spoof'},{occurredOn:'2030-02-29'},{occurredOn:'2030-06-02'},{occurredOn:'2030-05-01Z'}]) {
    bad({event:{...submitted,...patch}});
  }
  for (const patch of [{taskId:'hatch'},{taskId:'missing'},{pathway:''},{jurisdiction:'A Home'},{permitType:'a'.repeat(65)},
    {privateAddress:'Street'}]) bad({permit:{...permit,...patch}});
  bad({permit:null});
  bad({expectedVersion:'0'});
  bad({caseId:'a'.repeat(65)});
  bad({actor:{}});
  assert.throws(()=>store.recordPermitEvent({...start,permit:{...permit,revisionId:'unknown'}}),{code:'not_found'});
  assert.deepEqual(store.listPermitCases(),[]);
  assert.throws(()=>store.receipt(start.operationId),{code:'not_found'});
  store.recordPermitEvent(start);
  bad({operationId:'next',expectedVersion:1,event:{...submitted,kind:'approved'}});
  assert.equal(store.getPermitCase(caseId).version,1);
});

test('a later cycle or private note change cannot republish the same first response', t => {
  const {store,record} = fixture(t);
  store.setPermitSharing(enable);
  record(0,'intake_accepted','2030-02-28');
  const response = record(1,'corrections_requested','2030-03-15');
  const [published] = store.pendingPermitContributions();
  store.acknowledgePermitContribution(published);
  record(2,'resubmitted','2030-03-17');
  record(3,'approved','2030-03-21');
  const correction = record(4,'corrections_requested','2030-03-15',{corrects:response.event.id,note:'Updated file'});
  assert.deepEqual(store.pendingPermitContributions(),[]);
  record(5,'corrections_requested','2030-03-16',{corrects:correction.event.id});
  assert.deepEqual(store.pendingPermitContributions(),[{...published,version:6,outcome:{...group,days:16,observed:true}}]);
});

test('a failed write rolls back the case, event, outbox and receipt together', t => {
  const {store,db,record} = fixture(t);
  store.setPermitSharing(enable);
  db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON project_operations
    BEGIN SELECT RAISE(ABORT,'simulated write failure'); END`);
  assert.throws(()=>record(0,'intake_accepted','2030-03-01'),/simulated write failure/);
  assert.deepEqual(store.listPermitCases(),[]);
  assert.deepEqual(store.pendingPermitContributions(),[]);
  assert.ok(!store.events().events.some(event=>event.type==='project.permit_event_recorded'));
  db.exec('DROP TRIGGER fail_receipt');
  const {event} = record(0,'intake_accepted','2030-03-01');
  assert.deepEqual(store.getPermitCase(caseId).events,[event]);
  assert.equal(store.pendingPermitContributions().length,1);
});

test('the audit limit includes corrections and preserves the final retry receipt', t => {
  const {store,record} = fixture(t);
  let prior = record(0,'intake_accepted','2030-03-01');
  for (let index=1;index<=99;index++)
    prior = record(index,'intake_accepted','2030-03-01',{corrects:prior.event.id,note:String(index)});
  assert.throws(()=>record(100,'approved','2030-03-02'),/100 observations/);
  assert.deepEqual(record(99,'intake_accepted','2030-03-01',{corrects:prior.event.corrects,note:'99'}),prior);
  assert.equal(store.getPermitCase(caseId).events.length,100);
});
