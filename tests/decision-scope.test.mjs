import test from 'node:test';
import assert from 'node:assert/strict';
import {decisionObjects,decisionScope,objectRooms} from '../server/decision-scope.mjs';
import {diffProjectStates,mergeProjectStates} from '../shared/project-merge.mjs';

function fixture() {
  return {
    model:{
      levels:[{id:'upper'}],
      rooms:['den','hall','study'].map(id=>({id,levelId:'upper'})),
      walls:[
        {id:'shared/~wall',roomIds:['hall','den'],finishId:'clay',startMm:[0,0]},
        {id:'far',roomIds:['study']},
      ],
      openings:[{id:'arch',kind:'door',wallId:'shared/~wall',widthMm:880}],
      finishes:[{id:'clay',color:'#abc'}],
    },
    catalog:{assets:[{id:'shelf',widthMm:500}]},
    design:{instances:[
      {id:'oak',roomId:'hall',assetRevision:'shelf',wallMount:{wallId:'shared/~wall'}},
      {id:'pine',roomId:'study',assetRevision:'shelf'},
    ]},
  };
}

test('wall changes follow shared rooms, openings and mounts without including unrelated placements',()=>{
  const before=fixture(),after=fixture();
  after.model.walls[0].startMm[0]=90;
  const diff=diffProjectStates(before,after);
  assert.deepEqual(decisionScope(before,after,diff),{
    roomIds:['den','hall'],objectIds:['arch','oak','shared/~wall'],wideRoomIds:[],
  });
  assert.deepEqual(objectRooms(before,'arch'),['den','hall']);
  assert.deepEqual(objectRooms(before,'clay'),['den','hall']);
  assert.deepEqual(objectRooms(before,'unknown'),[]);
  assert.equal(decisionObjects(before).has('unknown'),false);
  after.model.walls[0].startMm[0]=0;
  after.model.openings=[];
  assert.deepEqual(decisionScope(before,after),{
    roomIds:['den','hall'],objectIds:['arch'],wideRoomIds:[],
  });
});

test('moves include both endpoints and asset changes follow every placement',()=>{
  const before=fixture(),after=fixture();
  after.design.instances[1].roomId='den';
  assert.deepEqual(decisionScope(before,after),{
    roomIds:['den','study'],objectIds:['pine'],wideRoomIds:[],
  });
  assert.deepEqual([...decisionObjects(before,after).get('pine')].sort(),['den','study']);
  after.catalog.assets[0].widthMm=800;
  assert.deepEqual(decisionScope(before,after),{
    roomIds:['den','hall','study'],objectIds:['oak','pine','shelf'],wideRoomIds:[],
  });
});

test('a first optional collection and mesh replacements resolve to their affected rooms',()=>{
  const before=fixture(),after=fixture();
  after.model.constraints=[{id:'space',instanceIds:['oak','pine']}];
  after.model.meshes=[{id:'frame',replaces:{group:'openings',id:'arch'}}];
  assert.deepEqual(objectRooms(after,'frame'),['den','hall']);
  assert.deepEqual(decisionScope(before,after),{
    roomIds:['den','hall','study'],objectIds:['frame','oak','pine','space'],wideRoomIds:[],
  });
});

test('built room evidence stays room-wide beside exact edits and unverifiable source stays unscoped',()=>{
  const before=fixture();
  before.source={commit:'a',build:{roomFingerprints:{hall:'1',study:'1',loft:'1'}}};
  const after=structuredClone(before);
  after.source.commit='b';
  assert.deepEqual(decisionScope(before,after),{roomIds:[],objectIds:[],wideRoomIds:[]});
  after.source.build.roomFingerprints.loft='2';
  after.design.instances[0].xMm=210;
  assert.deepEqual(decisionScope(before,after),{
    roomIds:['hall','loft'],objectIds:['oak'],wideRoomIds:['loft'],
  });
  assert.deepEqual(objectRooms(after,'loft'),['loft']);
  assert.deepEqual(objectRooms(after,'source:source-room%3Aloft:item:panel'),['loft']);
  assert.deepEqual(objectRooms(after,'source:source-room%3Aunknown:item:panel'),[]);
  assert.deepEqual(objectRooms(after,'source:%XX:item:panel'),[]);
  assert.deepEqual(objectRooms(after,'source:hall:item:panel'),[]);
  after.model.meshes=[{id:'run/1',roomId:'den'}];
  assert.deepEqual(objectRooms(after,'source:run%2F1:declared:tile',decisionObjects(before,after)),['den']);
});

test('unresolved conflicts retain scope even if the placeholder equals the target',()=>{
  const base=fixture(),source=fixture(),target=fixture();
  source.model.openings[0].widthMm=900;
  target.model.openings=[];
  const {candidate,conflicts}=mergeProjectStates(base,target,source,{},{checkRelationships:false});
  assert.equal(conflicts.length,1);
  assert.deepEqual(candidate,target);
  assert.deepEqual(decisionScope(target,candidate,undefined,conflicts,base,source),{
    roomIds:['den','hall'],objectIds:['arch'],wideRoomIds:[],
  });
});

test('room-level evidence and exact object changes remain distinguishable in a mixed proposal',()=>{
  const before=fixture(),after=fixture();
  after.model.rooms[0].polygonMm=[[0,0],[2000,0],[2000,1000],[0,1000]];
  after.design.instances[1].yMm=100;
  assert.deepEqual(decisionScope(before,after),{
    roomIds:['den','study'],objectIds:['pine'],wideRoomIds:['den'],
  });
});
