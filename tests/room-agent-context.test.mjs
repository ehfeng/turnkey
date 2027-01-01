import assert from 'node:assert/strict';
import test from 'node:test';
import {projectRoomContext,isCompleteRoomContext} from '../lib/room-agent-context.mjs';
import {roomEditContext} from '../server/room-edit-context.mjs';

// Different identifiers, nonzero room origin, mixed support and two objects
// with identical names. No agent benchmark fixture or local home on disk.
async function fixture(){
  const roomId='atelier',polygonMm=[[300,200],[6300,200],[6300,4200],[300,4200]];
  const assets=[
    {id:'seat',name:'Ash chair',placementEnvelope:{support:'floor',minMm:[-200,-200,0],maxMm:[200,200,710]}},
    {id:'shelf',placementEnvelope:{support:'wall',minMm:[-300,0,0],maxMm:[300,200,180]}},
  ];
  const state={
    model:{
      rooms:[{id:roomId,name:'Studio',levelId:'mezzanine',originMm:[300,200],yawDeg:0,polygonMm}],
      walls:polygonMm.map((startMm,i)=>({id:'w'+i,roomIds:[roomId],startMm,endMm:polygonMm[(i+1)%4],
        heightMm:2540,thicknessMm:i?100:120})),
      openings:[{id:'bay',wallId:'w1',kind:'window',widthMm:900,heightMm:850,sillMm:1050,offsetMm:1100}],
      constraints:[{id:'aisle',instanceIds:['near','far'],type:'minimum_clearance',minimumMm:800,priority:'required'}],
    },
    design:{instances:[
      {roomId,id:'near',assetRevision:'seat',xMm:950,yMm:710,zMm:0,yawDeg:90},
      {roomId,id:'far',assetRevision:'seat',xMm:2800,yMm:710,zMm:0,yawDeg:-90},
      {roomId,id:'rail',assetRevision:'shelf',xMm:1300,yMm:60,zMm:1220,yawDeg:0,wallMount:{wallId:'w0',side:'left'}},
    ]},
    catalog:{assets},
    records:{decisions:[{id:'paint',roomId,choice:'Ochre',status:'accepted'}]},
  };
  const c=await roomEditContext({projectId:'roan',listBranches:()=>[{name:'sketch',headRevisionId:'r8'}],
    getRevision:()=>({state}),relatedDecisions:()=>[{id:'keep',objectIds:['far'],summary:'Retain access'}]},
    {roomId,branch:'sketch'},{writer:true,names:new Set(['apply_project_edits'])});
  return {...c,selection:{instanceId:'near'}};
}

function unpack(table){
  return table.rows.map(values=>{
    const row={...table.shared};
    assert.equal(values.length,table.columns.length);
    for(const [i,k] of table.columns.entries()){
      if(k==='details')Object.assign(row,values[i]);
      else row[k]=values[i];
    }
    return row;
  });
}

test('projected JSON preserves readable identities, coordinate frames, anchors and every room fact',async()=>{
  const original=await fixture(),before=structuredClone(original);
  const compact=projectRoomContext(original);
  assert.ok(JSON.stringify(compact).length<JSON.stringify(original).length);
  assert.deepEqual(original,before);
  assert.equal(compact.furniture.columns[0],'id');
  assert.equal(compact.furniture.shared.placementEnvelope,'measured');
  assert.equal(compact.walls.shared.heightMm,2540);
  assert.equal(compact.selection.instanceId,'near');
  const json=JSON.parse(JSON.stringify(compact));
  const {schemaVersion,projectId,branch,roomId,revisionId,stale,...facts}=original;
  assert.deepEqual({...json,furniture:unpack(json.furniture),walls:unpack(json.walls)},facts);
  assert.equal(isCompleteRoomContext(compact),false);
  compact.furniture.rows[0][0]='changed';
  compact.openings[0].widthMm=0;
  compact.relatedDecisions[0].objectIds.length=0;
  compact.walls.rows[0][1][0]=0;
  assert.deepEqual(original,before);
});

test('read-only, stale, private, truncated, unknown or malformed snapshots remain detached full copies',async()=>{
  const original=await fixture();
  for(const patch of [{scope:'source_inputs',workingCopyId:'w1',draftVersion:1},{editPath:'working_copy'},
    {incomplete:true},{truncated:true},{omitted:{relatedDecisions:1}},{headRevisionId:'r9'},{stale:true},
    {canEdit:false},{schemaVersion:2},{warnings:['check support']},{selection:{instanceId:'elsewhere'}},
    {units:'cm'},{constraints:null},{coordinates:{}},{room:{...original.room,polygonMm:null}},{revisionId:''}]){
    const c={...original,...patch},copy=projectRoomContext(c);
    assert.deepEqual(copy,c);
    assert.notEqual(copy.furniture,c.furniture);
    assert.equal(isCompleteRoomContext(c),false);
  }
  assert.equal(isCompleteRoomContext({...original,canEdit:false},false),true);
  assert.equal(isCompleteRoomContext({...original,canEdit:null},false),false);
  for(const patch of [{id:'far'},{placementEnvelope:'unknown'},{xMm:NaN},{widthMm:null},{unexpectedAnchor:true},
    {bounds:null},{bounds:{minMm:[0,0],maxMm:[50,50]}},{solidCount:0},{offsetMm:0},{support:'wall'}]){
    const c=structuredClone(original);
    Object.assign(c.furniture[0],patch);
    assert.deepEqual(projectRoomContext(c),c);
  }
});

test('tiny rooms keep ordinary records when neither table would save space',async()=>{
  const c=await fixture();
  c.furniture=c.furniture.slice(0,1);
  c.walls=[];
  c.openings=[];
  c.constraints=[];
  c.relatedDecisions=[];
  assert.equal(isCompleteRoomContext(c),true);
  assert.deepEqual(projectRoomContext(c),c);
});
