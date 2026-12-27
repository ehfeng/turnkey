import { DesignError } from '../shared/design.mjs';
import { canonical } from '../shared/project.mjs';
import { firstRoomRank, requireProjectFloorPlan, validateProjectBoards } from '../shared/project-board.mjs';
import { downloadProjectImage } from './project-image-input.mjs';
import {initializeSchema} from './public-schemas.mjs';

const str = {type:'string', minLength:1, maxLength:1024};
const read = {revisionId:{...str, description:'Exact project revision to read.'}};
const write = {branch:str, baseRevisionId:{...str, description:'Observed branch revision for a typed edit.'},
  expectedHeadRevisionId:{...str, description:'Legacy strict expected head. Supply this or baseRevisionId.'},
  operationId:{...str, description:'Retry identical requests using this same ID.'}};
const schema = (fields,required=Object.keys(fields)) => ({
  type:'object', properties:{projectId:str,...fields}, required:['projectId',...required], additionalProperties:false
});
const writeSchema = fields => ({
  ...schema({...write,...fields},['branch','operationId',...Object.keys(fields)]),
  oneOf:[{required:['baseRevisionId']},{required:['expectedHeadRevisionId']}]
});
const identityFields = ['assetId','imageUrl','sourceUrl','role','projectRevisionId','prompt','inputImageIds'];
const pinIdentity = pin => canonical(Object.fromEntries(identityFields.map(key=>[key,pin[key]??null])));
function pinsByIdentity(pins) {
  const known = new Map();
  for (const pin of pins ?? []) {
    const identity = pinIdentity(pin);
    if (!known.has(identity)) known.set(identity,pin);
  }
  return known;
}
const blank = () => ({schemaVersion:1,floorPlans:[],pins:[],memberships:[],assets:[]});
const fail = message => { throw new DesignError(400,'invalid_pin',message); };
const itemSchema = {type:'object',properties:{
  title:str,role:{enum:['current_photo','model_render','inspiration','generated_concept']},
  assetId:{...str,description:'Verified project asset ID from an image upload.'}, imageUrl:str,sourceUrl:str,
  notes:{type:'string'}, rationale:{type:'string'}, price:{type:'number',minimum:0},
  currency:{...str,description:'ISO 4217 currency code for the listed price.'},
  dimensions:{type:'array',items:{type:'object',properties:{name:str,value:{type:'number',minimum:0},unit:str},required:['name','value','unit']}},
  dateChecked:{...str,description:'Date the product listing was checked (YYYY-MM-DD).'},
  assistant:{...str,description:'Assistant used for this research.'},conversationUrl:str,
  projectRevisionId:str,prompt:{type:'string'},inputImageIds:{type:'array',items:str}
}};
// A malformed member gets its own result alongside the rest of the batch.
const batchItemSchema = {anyOf:[itemSchema, {not:itemSchema,description:'Invalid item reported in the receipt.'}]};
function validateResearch(item) {
  for (const field of ['rationale','notes','assistant','conversationUrl','dateChecked','currency']) {
    if (item[field] != null && typeof item[field] !== 'string') fail(field + ' must be text.');
  }
  if (item.price != null && (!Number.isFinite(item.price) || item.price < 0)) fail('Price must be a nonnegative number.');
  if (item.currency != null && !/^[A-Z]{3}$/.test(item.currency)) fail('Supply a three-letter currency code.');
  if (item.dateChecked != null) {
    const date = new Date(item.dateChecked);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==item.dateChecked) fail('Supply a valid YYYY-MM-DD date checked.');
  }
  if (item.conversationUrl != null && !/^https?:$/.test(URL.parse(item.conversationUrl)?.protocol ?? '')) fail('Supply an HTTP or HTTPS conversation link.');
  if (item.dimensions != null && (!Array.isArray(item.dimensions) || item.dimensions.some(d => !d ||
      typeof d.name!=='string' || !d.name.trim() || !Number.isFinite(d.value) || d.value<0 || typeof d.unit!=='string' || !d.unit.trim()))) {
    fail('Dimensions require a name, a nonnegative value and units.');
  }
}

const floorPlanSchema = {type:'object',properties:{id:str,name:str,assetId:str,
  rooms:{type:'array',items:{type:'object',properties:{id:str,name:str,polygon:{type:'array',items:{
    type:'array',items:{type:'number',minimum:0,maximum:1}}}},required:['id','name','polygon']}}},
  required:['id','assetId','rooms'],additionalProperties:false};
const imageBase64 = {type:'string',minLength:1,maxLength:2000000,description:'Base64 image bytes without a data URL prefix. Maximum 2,000,000 encoded characters.'};
const imageFile = {type:'object',properties:{
  download_url:{type:'string',minLength:1,maxLength:16384},file_id:str,
  mime_type:{type:'string'},file_name:{type:'string'},
},required:['download_url','file_id'],additionalProperties:false};

const uploadImageTool = {
  name:'upload_project_image',
  description:'Stage an exact PNG, JPEG or WebP in this project and return its verified id, MIME type, dimensions and SHA-256. Supply one chat attachment (up to 32 MiB) or imageBase64. Use id as assetId in save_pins, attach_pin_image, or for a PNG floor plan.',
  inputSchema:{...schema({file:imageFile,imageBase64},[]),oneOf:[{required:['file']},{required:['imageBase64']}]},
  _meta:{'openai/fileParams':['file']},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true},
};
export const initializeTool = {
  name:'initialize_project',
  outputSchema:initializeSchema,
  description:'Create the first revision of an empty project. Read the setup topic for the model format. Supply the geometry in millimeters. Omit floorPlan when working from measurements alone.',
  inputSchema:schema({branch:str,operationId:str,
    state:{type:'object',description:'Supply model and design. Without a PNG, include levels, rooms with polygonMm, walls with roomIds, startMm, endMm, heightMm and thicknessMm, and openings (empty if none).'},
    floorPlan:{...floorPlanSchema,description:'Optional verified PNG asset and normalized room regions.'},
  },['branch','operationId','state']),
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
};
// Account discovery can advertise setup before there is a project to query.
export const setupTools = [uploadImageTool, initializeTool];

function decodeImageBase64(encoded) {
  let raw;
  try { raw=atob(encoded); }
  catch { throw new DesignError(400,'invalid_image','Supply base64 image bytes without a data URL prefix.'); }
  return Uint8Array.from(raw,character=>character.charCodeAt(0));
}
const roomLinkFor = ({projectId,revisionId,roomId}) => '/design.html?' + new URLSearchParams({
  projectId,revision:revisionId,room:roomId
});

function verifiedAsset(boards, assetId, resolveAsset) {
  if (!assetId) return null;
  const asset = boards.assets?.find(a => a.id === assetId) ?? resolveAsset?.(assetId);
  if (!asset || asset.id !== assetId) fail('Unknown image asset.');
  return asset;
}

// Validate the candidate before attaching bytes to a revision. An invalid item
// must leave both the staged upload and every other item in the batch alone.
function saveItem(boards, known, input, index, createdAt, resolveAsset) {
  const item = input.items[index];
  if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Expected a reference object.');
  validateResearch(item);
  const asset = verifiedAsset(boards,item.assetId,resolveAsset);
  const assets = boards.assets ?? [];
  const nextAssets = asset && !assets.some(a => a.id === asset.id) ? [...assets,asset] : assets;
  const pins = boards.pins ?? [], memberships = boards.memberships ?? [];
  const identity = pinIdentity(item), existing = known.get(identity);
  const newId = 'pin:'+input.operationId+':'+index;
  const candidatePin = {...item,id:newId,savedBy:input.actor,createdAt,createdInOperationId:input.operationId};
  // A new pin is checked with its membership below. A duplicate is never saved,
  // so report any problem with it here.
  if (existing) validateProjectBoards({...boards,assets:nextAssets,pins:[...pins,candidatePin]});
  if (existing && (input.roomId === 'inbox' || memberships.some(m => m.roomId===input.roomId && m.pinId===existing.id))) {
    return {index,pinId:existing.id,status:'existing'};
  }
  const pinId = existing?.id ?? newId;
  const member = {id:'membership:'+input.operationId+':'+index,roomId:input.roomId,pinId,
    status:'Idea',rank:firstRoomRank(memberships,input.roomId)};
  const candidate = {...boards,assets:nextAssets,pins:existing ? pins : [...pins,candidatePin],
    memberships:input.roomId === 'inbox' ? memberships : [...memberships,member]};
  validateProjectBoards(candidate);
  Object.assign(boards,candidate);
  if (!existing) known.set(identity,candidatePin);
  return {index,pinId,status:'created'};
}

function updateFloorPlan(boards, floorPlan, resolveAsset) {
  const asset = verifiedAsset(boards,floorPlan.assetId,resolveAsset);
  if (asset?.mimeType !== 'image/png') fail('Floor plans require an uploaded PNG.');
  const plan = {...floorPlan,width:asset.width,height:asset.height};
  boards.floorPlans ??= [];
  boards.assets ??= [];
  if (!boards.assets.some(a => a.id===asset.id)) boards.assets.push(asset);
  const index = boards.floorPlans.findIndex(p=>p.id===plan.id);
  if (index < 0) boards.floorPlans.push(plan);
  else boards.floorPlans[index] = plan;
  requireProjectFloorPlan(boards);
}

function requireMeasuredModel({model,design}) {
  // The store validates polygon topology, dimensions (including height and
  // thickness on every wall), design and references before writing the revision.
  const {levels,rooms,walls} = model ?? {};
  if (!design || !Array.isArray(levels) || !levels.length ||
      !Array.isArray(rooms) || !rooms.length || rooms.some(room=>!Array.isArray(room?.polygonMm)) ||
      !Array.isArray(walls) || !walls.some(wall=>Array.isArray(wall?.roomIds) && wall.roomIds.length)) {
    throw new DesignError(400,'invalid_model',
      'Without a floor plan, supply a design, levels, measured room polygons and room walls with height and thickness.',
      {documentationTopic:'setup',path:'/state/model'});
  }
}

// Both evaluation and the first save prepare the same native project inputs.
export function prepareInitialState(state,floorPlan,{initialViewer,resolveAsset}) {
  if (initialViewer) state.viewer=structuredClone(initialViewer);
  state.boards??=blank();
  validateProjectBoards(state.boards);
  // At setup every referenced asset must already be verified by this project.
  for (const asset of state.boards.assets??[]) {
    const uploaded=resolveAsset?.(asset.id);
    if (!uploaded || canonical(asset)!==canonical(uploaded)) fail('Project setup requires verified uploaded assets.');
  }
  if (floorPlan === undefined) requireMeasuredModel(state);
  else updateFloorPlan(state.boards,floorPlan,resolveAsset);
}

const additiveWrites = new Set(['save_pins','assign_pin_room','upload_floor_plan']);

export function projectBoardTools(store, {resolveAsset,roomLink = roomLinkFor,initialViewer,viewerLink,uploadFloorPlan,uploadProjectImage,imageFileOrigins,preparePinSave} = {}) {
  const tools = [];
  const add = (name,description,inputSchema,mutates,execute) => tools.push({name,description,inputSchema,mutates,execute,
    annotations:{readOnlyHint:!mutates,destructiveHint:mutates && !additiveWrites.has(name),idempotentHint:true,openWorldHint:false}});
  const boards = id => store.getRevision(id,{kinds:['boards']}).state.boards ?? blank();
  function save(tool,input,change) {
    const {branch,operationId,actor,baseRevisionId,expectedHeadRevisionId,...args} = input;
    if (Boolean(baseRevisionId) === Boolean(expectedHeadRevisionId)) fail('Supply exactly one baseRevisionId or expectedHeadRevisionId.');
    const selector = baseRevisionId ? {baseRevisionId} : {expectedHeadRevisionId};
    function apply(state,createdAt,lookup) {
      const result = change(state.boards,createdAt,lookup);
      validateProjectBoards(state.boards);
      return result;
    }
    const receipt = store.updateBoards({branch,operationId,actor,tool,arguments:args,...selector},
      (state,createdAt) => apply(state,createdAt,resolveAsset),
      original => {
        const base = store.getRevision(expectedHeadRevisionId);
        const {createdAt} = store.getRevision(original.revisionId,{includeState:false});
        // The old tool only accepted assets already attached to its base.
        return {...original,...apply(base.state,createdAt,undefined).result};
      },tool==='save_pins' ? preparePinSave : undefined);
    if (!input.roomId) return receipt;
    const withRoomLink = result => ({...result,roomLink:roomLink({projectId:store.projectId,revisionId:result.revisionId,roomId:input.roomId})});
    return receipt?.then ? receipt.then(withRoomLink) : withRoomLink(receipt);
  }
  add('list_boards','List mapped rooms and room reference boards at an exact revision.',schema(read),false,input=>{
    const state=boards(input.revisionId),rooms=new Map();
    for(const plan of state.floorPlans??[])for(const room of plan.rooms)rooms.set(room.id,{id:room.id,name:room.name,floorPlanId:plan.id});
    for(const member of state.memberships??[])if(!rooms.has(member.roomId))rooms.set(member.roomId,{id:member.roomId,name:member.roomId});
    return {revisionId:input.revisionId,boards:[{id:'inbox',name:'Inbox'},...rooms.values()]};
  });
  add('search_pins','Search title, notes or source URL in saved room order.',schema({...read,roomId:str,query:{type:'string'},status:{enum:['Idea','Shortlist','Chosen']},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}},['revisionId','roomId']),false,input=>{
    const b=boards(input.revisionId),pins=new Map((b.pins??[]).map(p=>[p.id,p])),q=(input.query??'').toLowerCase();
    let rows;
    if (input.roomId==='inbox') {
      const assigned = new Set((b.memberships??[]).map(m=>m.pinId));
      rows = input.status ? [] : [...pins.values()].filter(p=>!assigned.has(p.id)).reverse().map(pin=>({pin}));
    } else {
      rows=(b.memberships??[]).filter(m=>m.roomId===input.roomId&&(!input.status||m.status===input.status))
        .sort((a,b)=>a.rank-b.rank||a.pinId.localeCompare(b.pinId)).map(m=>({pin:pins.get(m.pinId),membership:m}));
    }
    rows=rows.filter(r=>r.pin&&[r.pin.title,r.pin.notes,r.pin.sourceUrl].some(v=>String(v??'').toLowerCase().includes(q)));
    const start=input.offset??0,end=start+(input.limit??50);
    return {revisionId:input.revisionId,items:rows.slice(start,end),nextOffset:end<rows.length?end:null};
  });
  add('get_pin','Read an image reference, provenance and all room memberships.',schema({...read,pinId:str}),false,input=>{
    const b=boards(input.revisionId),pin=b.pins?.find(p=>p.id===input.pinId);
    if(!pin) throw new DesignError(404,'not_found','Pin was not found.');
    return {revisionId:input.revisionId,pin,memberships:b.memberships?.filter(m=>m.pinId===pin.id)??[]};
  });
  add('save_pins','Save 1–20 references to a room or Inbox. Supply verified upload IDs for exact images. Preserve original URLs and variant parameters. Omit unknown research fields. Results report created, existing or invalid per item. Source-backed changes require a successful build before saving.',writeSchema({roomId:str,items:{type:'array',maxItems:20,items:batchItemSchema}}),true,input=>save('save_pins',input,(b,createdAt,lookup)=>{
    if (!input.items.length || input.items.length > 20) fail('Supply 1–20 references.');
    const known = pinsByIdentity(b.pins);
    const results = input.items.map((_,index) => {
      try { return saveItem(b,known,input,index,createdAt,lookup); }
      catch (error) {
        if (!(error instanceof DesignError) || error.status !== 400) throw error;
        return {index,status:'invalid',error:error.message};
      }
    });
    const created = results.filter(r=>r.status==='created').map(r=>r.pinId);
    return {changed:created.length>0, affectedObjectIds:[...new Set([input.roomId,...created])],result:{roomId:input.roomId,results}};
  }));
  add('attach_pin_image','Attach the uploaded exact photo to an existing link card, preserving its ID, source URL, notes and room memberships.',writeSchema({roomId:str,pinId:str,assetId:str}),true,input=>save('attach_pin_image',input,(b,_createdAt,lookup)=>{
    const pin=b.pins?.find(p=>p.id===input.pinId);
    if (!pin) fail('Unknown pin.');
    const memberships=(b.memberships??[]).filter(m=>m.pinId===pin.id);
    if (!(memberships.length ? memberships.some(m=>m.roomId===input.roomId) : input.roomId==='inbox')) fail('Pin is not on this board.');
    const asset=verifiedAsset(b,input.assetId,lookup);
    b.assets??=[];
    if (!b.assets.some(a=>a.id===asset.id)) b.assets.push(asset);
    const changed=pin.assetId!==asset.id;
    pin.assetId=asset.id;
    return {changed,result:{pinId:pin.id,roomId:input.roomId},affectedObjectIds:[...new Set([input.roomId,pin.id,...memberships.map(m=>m.roomId)])]};
  }));
  add('set_pin_status','Change one room-specific status.',writeSchema({roomId:str,pinId:str,status:{enum:['Idea','Shortlist','Chosen']}}),true,input=>save('set_pin_status',input,b=>{
    const member=b.memberships?.find(m=>m.roomId===input.roomId&&m.pinId===input.pinId);
    if (!member) fail('Pin is not in that room.');
    const changed=member.status!==input.status;
    member.status=input.status;
    return {changed,result:{pinId:input.pinId,roomId:input.roomId},affectedObjectIds:[input.roomId,input.pinId]};
  }));
  add('assign_pin_room','Attach an existing pin to another room while preserving its other memberships.',writeSchema({roomId:str,pinId:str}),true,input=>save('assign_pin_room',input,b=>{
    if (input.roomId==='inbox') fail('Inbox contains unassigned pins.');
    if (!b.pins?.some(p=>p.id===input.pinId)) fail('Unknown pin.');
    b.memberships??=[];
    const changed=!b.memberships.some(m=>m.roomId===input.roomId&&m.pinId===input.pinId);
    if (changed) b.memberships.push({id:'membership:'+input.operationId,roomId:input.roomId,pinId:input.pinId,status:'Idea',rank:firstRoomRank(b.memberships,input.roomId)});
    return {changed,result:{pinId:input.pinId,roomId:input.roomId},affectedObjectIds:[input.roomId,input.pinId]};
  }));
  add('edit_pin_notes','Save shared pin notes.',writeSchema({pinId:str,roomId:str,notes:{type:'string'}}),true,input=>save('edit_pin_notes',input,b=>{
    const pin=b.pins?.find(p=>p.id===input.pinId);
    if (!pin) fail('Unknown pin.');
    const rooms=(b.memberships??[]).filter(m=>m.pinId===pin.id).map(m=>m.roomId);
    if (!(rooms.length ? rooms.includes(input.roomId) : input.roomId==='inbox')) fail('Pin is not on this board.');
    const changed=(pin.notes??'')!==input.notes;
    pin.notes=input.notes;
    return {changed,result:{pinId:pin.id,roomId:input.roomId},affectedObjectIds:[...new Set([pin.id,input.roomId,...rooms])]};
  }));
  add('reorder_pin','Move a pin before another pin in this room. Use an empty beforePinId to move it to the end.',writeSchema({roomId:str,pinId:str,beforePinId:{type:'string'}}),true,input=>save('reorder_pin',input,b=>{
    const order=(b.memberships??[]).filter(m=>m.roomId===input.roomId).sort((a,b)=>a.rank-b.rank||a.pinId.localeCompare(b.pinId));
    const from=order.findIndex(m=>m.pinId===input.pinId);
    if (from<0) fail('Pin is not on this board.');
    if (input.pinId===input.beforePinId) fail('Choose a different destination.');
    const [moved]=order.splice(from,1);
    const to=input.beforePinId ? order.findIndex(m=>m.pinId===input.beforePinId) : order.length;
    if (to<0) fail('Destination pin is not on this board.');
    order.splice(to,0,moved);
    if (to!==from) order.forEach((m,i)=>{m.rank=i;});
    return {changed:to!==from,result:{roomId:input.roomId,pinId:input.pinId},affectedObjectIds:[input.roomId,...order.slice(Math.min(from,to),Math.max(from,to)+1).map(m=>m.pinId)]};
  }));
  add('assign_board_pins','Move or copy selected references together. Moving to Inbox removes only the current membership.',writeSchema({roomId:str,destinationRoomId:str,pinIds:{type:'array',items:str,maxItems:1000},mode:{enum:['move','copy']}}),true,input=>save('assign_board_pins',input,b=>{
    const {roomId,destinationRoomId,pinIds,mode}=input;
    if (!pinIds.length || new Set(pinIds).size!==pinIds.length || destinationRoomId===roomId || (destinationRoomId==='inbox' && mode==='copy')) fail('Choose distinct pins and a valid destination.');
    b.memberships??=[];
    for (const [index,pinId] of pinIds.entries()) {
      const assigned=b.memberships.filter(m=>m.pinId===pinId);
      if (!b.pins?.some(p=>p.id===pinId) || (roomId==='inbox' ? assigned.length>0 : !assigned.some(m=>m.roomId===roomId))) fail('A selected pin is not on this board.');
      if (destinationRoomId!=='inbox' && !assigned.some(m=>m.roomId===destinationRoomId)) {
        b.memberships.push({id:'membership:'+input.operationId+':'+index,pinId,roomId:destinationRoomId,status:'Idea',rank:firstRoomRank(b.memberships,destinationRoomId)});
      }
      if (mode==='move' && roomId!=='inbox') b.memberships=b.memberships.filter(m=>m.roomId!==roomId||m.pinId!==pinId);
    }
    return {changed:true,result:{roomId,destinationRoomId,pinIds},affectedObjectIds:[...new Set([roomId,destinationRoomId,...pinIds])]};
  }));
  add('set_floor_plan','Map or update a verified PNG with normalized room polygons. Keep stable room IDs when changing names or boundaries.',writeSchema({floorPlan:floorPlanSchema}),true,input=>save('set_floor_plan',input,(b,_createdAt,lookup)=>{
    const previous = b.floorPlans?.find(p=>p.id===input.floorPlan.id);
    updateFloorPlan(b,input.floorPlan,lookup);
    const plan=b.floorPlans.find(p=>p.id===input.floorPlan.id);
    return {changed:!previous || canonical(plan)!==canonical(previous),result:{floorPlanId:plan.id},affectedObjectIds:[...new Set([plan.id,...(previous?.rooms??[]).map(r=>r.id),...plan.rooms.map(r=>r.id)])]};
  }));
  if (uploadProjectImage) {
    tools.push({
      ...uploadImageTool,mutates:true,
      async execute({file,imageBase64}) {
        if (Boolean(file) === Boolean(imageBase64)) throw new DesignError(400,'invalid_arguments','Supply exactly one file or imageBase64.');
        const bytes=file ? await downloadProjectImage(file,imageFileOrigins) : decodeImageBase64(imageBase64);
        return uploadProjectImage(bytes);
      },
    });
  }
  if (uploadFloorPlan) {
    add('upload_floor_plan','Upload a PNG floor plan as base64 and use the returned id as floorPlan.assetId in initialize_project.',
      schema({pngBase64:imageBase64}),true,({pngBase64})=>uploadFloorPlan(decodeImageBase64(pngBase64)));
  }
  tools.push({...initializeTool,mutates:true,execute(input) {
    const result=store.initializeProject(input,state=>{
      prepareInitialState(state,input.floorPlan,{initialViewer,resolveAsset});
    });
    if (!viewerLink) return result;
    const viewerUrl=viewerLink(result);
    return viewerUrl?.then ? viewerUrl.then(url=>({...result,viewerUrl:url})) : {...result,viewerUrl};
  }});
  return tools;
}
