import assert from 'node:assert/strict';
import test from 'node:test';
import {compileSourceScene} from 'turnkey/authoring-scene';

const schedule = `item_id,name,phase,option_id
desk,Plain,proposed,
desk,Reed,proposed,reed
desk,Willow,proposed,willow
lamp,Brass,existing,
`;

// Each room records the arguments seen by its builder in the actual compiled mesh.
const rooms = [
  {id:'weaving', options:['reed','willow'], fallback:'willow', schedule, expected:['willow','Willow','Brass']},
  {id:'office', fallback:'willow', schedule, requested:'reed', expected:['reed','Reed','Brass']},
  {id:'study', fallback:'reed', schedule, requested:'retired', expected:['reed','Reed','Brass']},
  {id:'library', fallback:'retired', schedule, expected:['','Plain','Brass']},
  {id:'attic', options:[{id:'ash',label:'Ash'}], fallback:'ash', schedule, expected:['ash','Plain','Brass']},
  {id:'studio', options:['lime'], fallback:'lime', requested:'', expected:['lime']},
  {id:'landing', options:['','lime'], fallback:'lime', expected:['lime']},
  {id:'porch', options:['','lime'], fallback:'lime', requested:'', expected:['']},
  {id:'loft', expected:['']},
  {id:'gallery', requested:'legacy', expected:['legacy']},
];

for (const runtime of ['quickjs','browser']) {
  test(`${runtime} source rooms resolve one option for the builder and its furniture`, {
    skip:runtime === 'browser' && !process.env.TURNKEY_SOURCE_BROWSER,
  }, async () => {
    // Project aliases must not change how the runtime resolves options.
    const imports = {'turnkey/furniture':'alternate.mjs','./frame.mjs':'alternate.mjs'};
    const manifest = {runtime,rooms:{},imports};
    const files = new Map([['alternate.mjs',Buffer.from("throw Error('Unexpected project alias')")]]);
    const model = {schemaVersion:1,levels:[{id:'ridge',name:'Ridge',elevationMm:0}],rooms:[],walls:[],openings:[]};
    for (const [index,{id,options,fallback,requested,schedule}] of rooms.entries()) {
      const x = index * 3000;
      model.rooms.push({id,name:id,levelId:'ridge',originMm:[x,0],
        polygonMm:[[x,0],[x+3000,0],[x+3000,3000],[x,3000]]});
      if (requested !== undefined) manifest.rooms[id] = {option:requested};
      if (schedule) files.set(`rooms/${id}/furniture.csv`,Buffer.from(schedule));
      files.set(`rooms/${id}/model/build.mjs`,Buffer.from(`
        ${options ? 'export const options = '+JSON.stringify(options)+';' : ''}
        ${fallback ? 'export const DEFAULT_OPTION = '+JSON.stringify(fallback)+';' : ''}
        export function buildRoom({THREE,option,furniture}) {
          const room = new THREE.Group();
          room.userData.selection = [option,...furniture.map(row => row.name)];
          const panel = new THREE.Mesh(new THREE.BoxGeometry());
          panel.position.set(1,1,-1);
          return room.add(panel);
        }`));
    }
    files.set('turnkey.source.json',Buffer.from(JSON.stringify(manifest)));
    const {state,blobs,strictValidated} = await compileSourceScene({
      state:{model,design:{instances:[]}}, read:path=>files.get(path), readAsset:()=>null,
    });
    assert.equal(strictValidated,true);
    for (const {id,expected} of rooms) {
      const mesh = state.model.meshes.find(row => row.roomId === id);
      const document = JSON.parse(blobs.get(mesh.assetRevision));
      assert.deepEqual(document.object.userData.selection,expected,id);
    }
  });
}
