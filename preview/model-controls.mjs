import {poseOnSurface} from './surface-placement.mjs';
import {addShortcut,learnShortcut,matchesPlainKey,shortcutKeys} from './keyboard-hints.mjs';

// All controls edit the same private trial used by the stage and site tools.
// The outer editor owns permissions, frame acknowledgement, undo and publication.
export function mountModelControls({container,getState,getRoomId,apply,onError,onStatus,pickSurface,cancelPick}) {
  const doc=container.ownerDocument;
  const root=doc.createElement('section');
  container.append(root);
  const noop=()=>{};
  const feedback=doc.createElement('p'); feedback.setAttribute('role','status');
  const report=error=>{feedback.textContent=error.message;(onError??noop)(error);};
  function element(tag,text) {
    const node=doc.createElement(tag);
    if (text!==undefined) node.textContent=text;
    return node;
  }
  function section(name) {
    const details=element('details');details.append(element('summary',name));root.append(details);
    return details;
  }
  function form(parent,name) {
    const f=element('form');f.setAttribute('aria-label',name);parent.append(f);return f;
  }
  function field(parent,label,name,kind='text',required=true) {
    const wrap=element('label',label),node=element(kind==='select'?'select':kind==='textarea'?'textarea':'input');
    node.name=name;node.required=required;
    if(node.tagName==='INPUT'){node.type=kind;if(kind==='number')node.step='any';}
    wrap.append(node);parent.append(wrap);return node;
  }
  function choices(node,rows) {
    const options=rows.map(row=>[row.id,row.name??row.id]);
    const signature=JSON.stringify(options);
    if(node.dataset.signature===signature)return;
    const value=node.value;
    node.replaceChildren(...options.map(([id,label])=>{const option=element('option',label);option.value=id;return option;}));
    if(options.some(([id])=>id===value)) node.value=value;
    node.dataset.signature=signature;
  }
  let busy=false;
  async function run(edit) {
    if(busy)return;
    busy=true;
    try {
      await apply([edit()]);feedback.textContent='Preview updated.';(onStatus??noop)('Previewing unsaved edits.');refresh();
    } catch(error){report(error);} finally{busy=false;}
  }
  function submit(f,label,edit) {
    const button=element('button',label);button.type='submit';f.append(button);
    f.addEventListener('submit',event=>{event.preventDefault();void run(edit);});
    return button;
  }
  function removeButton(f,label,edit) {
    const button=element('button',label);button.type='button';f.append(button);
    button.addEventListener('click',()=>void run(edit));
  }
  function numbers(node,keys) {
    return Object.fromEntries(keys.map(key=>[key,node.elements.namedItem(key).valueAsNumber]));
  }
  const openingSection=section('Existing openings'),openingForm=form(openingSection,'Edit opening');
  const openingSelect=field(openingForm,'Opening','opening','select');
  const openingFields=['offsetMm','widthMm','sillMm','heightMm'];
  for(const [i,label] of ['Offset (mm)','Width (mm)','Sill (mm)','Height (mm)'].entries())field(openingForm,label,openingFields[i],'number');
  const doorType=field(openingForm,'Door type','doorType','select');
  choices(doorType,[{id:'plain',name:'Open doorway'},{id:'inline-sliding',name:'Inline sliding closet door'}]);
  const faceSide=field(openingForm,'Front face, looking from wall start to end','faceSide','select');
  choices(faceSide,[{id:'right',name:'Right'},{id:'left',name:'Left'}]);
  function showDoorSide() {
    faceSide.parentNode.hidden=doorType.parentNode.hidden || doorType.value!=='inline-sliding';
  }
  doorType.addEventListener('change',showDoorSide);
  submit(openingForm,'Preview opening change',()=>{
    const edit={type:'edit_opening',id:openingSelect.value,...numbers(openingForm,openingFields)};
    const current=getState().model.openings.find(o=>o.id===edit.id);
    if(current.kind==='door') {
      if(doorType.value==='inline-sliding') {
        edit.doorType=doorType.value;
        if(faceSide.value!==(current.faceSide??'right')) edit.faceSide=faceSide.value;
      } else if(current.doorType) edit.doorType=null;
    }
    return edit;
  });
  removeButton(openingForm,'Remove opening from preview',()=>({type:'remove_opening',id:openingSelect.value}));

  const furnitureSection=section('Furniture placement');
  furnitureSection.className='placement-section';
  const poseFields=['xMm','yMm','zMm','yawDeg'];
  function poseForm(name) {
    const f=form(furnitureSection,name);
    const target=field(f,name.startsWith('Place')?'Catalog asset':'Placed item','target','select');
    const room=field(f,'Destination room','room','select');
    const precise=element('details');precise.append(element('summary','Coordinates and rotation'));f.append(precise);
    precise.open=!getState()?.source;
    for(const [i,label] of ['X (mm)','Y (mm)','Z (mm)','Rotation (degrees)'].entries())field(precise,label,poseFields[i],'number').value='0';
    return {f,target,room};
  }
  const place=poseForm('Place furniture');
  submit(place.f,'Place furniture in preview',()=>({type:'place_furniture',instance:{id:'furniture-'+crypto.randomUUID(),assetRevision:place.target.value,roomId:place.room.value,...numbers(place.f,poseFields)}}));
  const move=poseForm('Move or rotate furniture');
  submit(move.f,'Preview furniture pose',()=>({type:'move_furniture',id:move.target.value,pose:{roomId:move.room.value,...numbers(move.f,poseFields)}}));
  removeButton(move.f,'Remove furniture from preview',()=>({type:'remove_furniture',id:move.target.value}));

  if (pickSurface) {
    const cancel=element('button','Cancel placement');cancel.type='button';cancel.hidden=true;
    addShortcut(cancel,'furniture.cancel');
    cancel.onclick=()=>cancelPick?.();furnitureSection.append(cancel);
    // The authored preview may be in an iframe while the workspace still has focus.
    function cancelOnEscape(event) {
      if(!cancelPick||!matchesPlainKey(event,shortcutKeys('furniture.cancel'))||doc.fullscreenElement||
          event.target.closest?.('dialog[open], input, textarea, select, [contenteditable]'))return;
      event.preventDefault();
      cancelPick();
      learnShortcut('furniture.cancel');
    }
    async function pick() {
      cancel.hidden=false;
      doc.addEventListener('keydown',cancelOnEscape);
      try {return await pickSurface();}
      finally {
        doc.removeEventListener('keydown',cancelOnEscape);
        cancel.hidden=true;
      }
    }
    for(const [form,isMove] of [[place,false],[move,true]]) {
      const button=element('button',isMove?'Move to a point in 3D':'Place on a surface in 3D');
      button.type='button';form.room.parentNode.after(button);
      button.onclick=async()=>{
        if(busy)return;
        busy=true;
        const state=getState(),roomId=form.room.value;
        const item=isMove && state.design.instances.find(row=>row.id===form.target.value);
        const assetId=isMove?item?.assetRevision:form.target.value;
        const surface=state.catalog.assets.find(row=>row.id===assetId)?.placementEnvelope?.support==='wall'?'wall face':'floor';
        feedback.textContent='Click the '+surface+' in the 3D preview.';(onStatus??noop)(feedback.textContent);
        try {
          const hit=await pick();
          if(getState()!==state) throw Error('The design changed. Select the placement again.');
          const pose=poseOnSurface(state,hit,roomId,assetId,item?.yawDeg??0);
          await apply([isMove?{type:'move_furniture',id:item.id,pose}:{type:'place_furniture',instance:{id:'furniture-'+crypto.randomUUID(),assetRevision:assetId,...pose}}]);
          feedback.textContent='Placement previewed. Save edits to keep it.';(onStatus??noop)(feedback.textContent);refresh();
        } catch(error){report(error);} finally {busy=false;}
      };
    }
    const rotate=element('button','Rotate 5°');rotate.type='button';move.f.append(rotate);
    rotate.onclick=()=>run(()=>{
      const item=getState().design.instances.find(row=>row.id===move.target.value);
      if(!item) throw Error('Select a placed item.');
      return {type:'move_furniture',id:item.id,pose:{yawDeg:item.yawDeg+5}};
    });
  }

  const recordsSection=section('Add evidence and project records');
  const common=form(recordsSection,'Add project record');
  const kind=field(common,'Record type','kind','select');
  choices(kind,[{id:'add_evidence',name:'Source evidence'},{id:'add_measurement',name:'Measurement'},{id:'record_decision',name:'Design decision'},
    {id:'record_permit',name:'Permit record'},{id:'record_validation',name:'Validation result'}]);
  const room=field(common,'Room','room','select'), prior=field(common,'Record this corrects (optional)','supersedesId','text',false);
  const dataPanel=element('div');common.append(dataPanel);
  function recordFields() {
    dataPanel.replaceChildren();
    const add=(label,id,type='text',required=true)=>field(dataPanel,label,id,type,required);
    const select=(label,id,values)=>{const node=add(label,id,'select');choices(node,values.map(id=>({id})));};
    switch(kind.value){
      case 'add_evidence':
        add('Original source URL or path','source');add('Source annotation (optional)','annotation','textarea',false);break;
      case 'add_measurement':
        add('Original reading','value');add('Original units','units');add('Normalized millimeters (blank if unknown)','normalizedMm','number',false);
        select('Classification','classification',['measured','reported','inferred','assumed']);add('Measurement method','method');break;
      case 'record_decision':
        add('Question ID','questionId');add('Choice','choice');select('Status','status',['proposed','accepted']);
        add('Rationale','rationale','textarea');break;
      case 'record_permit':
        add('Scope of work','scope','textarea');add('Submission or review status','status');add('Frozen revision ID (optional)','releaseRevision','text',false);
        add('Deliverable SHA-256 digests (one per line)','artifacts','textarea',false);break;
      case 'record_validation':
        add('Rule revision','ruleRevision');add('Checked design revision','inputRevisionId');select('Result','result',['passed','failed']);
        add('Result details','details','textarea');break;
    }
    add('Supporting evidence IDs (one per line)','evidenceIds','textarea',false);
  }
  kind.addEventListener('change',recordFields);recordFields();
  submit(common,'Preview record',()=>{
    const data=new FormData(common);
    const value=key=>String(data.get(key)??'').trim();
    const lines=key=>value(key).split(/\r?\n/).filter(Boolean);
    const type=kind.value;
    const row={id:crypto.randomUUID(),roomId:room.value,evidenceIds:lines('evidenceIds')};
    if (type==='add_evidence'){
      const source=value('source');row[/^https?:\/\//i.test(source)?'sourceUrl':'sourcePath']=source;
      if (value('annotation')) row.annotation=value('annotation');
    } else if (type==='add_measurement') {
      row.original={value:value('value'),units:value('units')};
      row.normalizedMm=value('normalizedMm')===''?null:Number(value('normalizedMm'));
      row.classification=value('classification');row.method=value('method');
    } else if (type==='record_decision') {
      Object.assign(row,{questionId:value('questionId'),choice:value('choice'),status:value('status'),rationale:value('rationale')});
    } else if (type==='record_permit') {
      Object.assign(row,{scope:value('scope'),status:value('status')});
      if (value('releaseRevision')||lines('artifacts').length) row.frozenRelease={revisionId:value('releaseRevision'),artifacts:lines('artifacts').map(sha256=>({sha256}))};
    } else {
      Object.assign(row,{ruleRevision:value('ruleRevision'),inputRevisionId:value('inputRevisionId'),valid:value('result')==='passed',details:value('details')});
    }
    return {type,record:row,...(prior.value.trim()?{supersedesId:prior.value.trim()}:{})};
  });
  root.append(feedback);
  let lastOpening='',lastFurniture='',selectedRoom;
  function loadPose(force=false) {
    const s=getState();if(!s?.model)return;
    const o=s.model.openings.find(o=>o.id===openingSelect.value);
    if (o && (force||lastOpening!==JSON.stringify(o))) {
      for(const key of openingFields) openingForm.elements.namedItem(key).value=String(o[key]);
      doorType.parentNode.hidden=o.kind!=='door';
      doorType.value=o.doorType??'plain';
      faceSide.value=o.faceSide??'right';
      showDoorSide();
      lastOpening=JSON.stringify(o);
    }
    const item=s.design.instances.find(i=>i.id===move.target.value);
    if(item && (force||lastFurniture!==JSON.stringify(item))) {
      for(const key of poseFields) move.f.elements.namedItem(key).value=String(item[key]);
      move.room.value=item.roomId;lastFurniture=JSON.stringify(item);
    }
  }
  openingSelect.addEventListener('change',()=>loadPose(true));move.target.addEventListener('change',()=>loadPose(true));
  function refresh() {
    const s=getState();if(!s?.model){root.hidden=true;return;}
    root.hidden=false;const view=getRoomId?.(), model=s.model;
    const walls=new Set(model.walls.filter(w=>!view||w.roomIds.includes(view)).map(w=>w.id));
    const openings=model.openings.filter(o=>walls.has(o.wallId));choices(openingSelect,openings);
    openingSection.hidden=!openings.length;
    if (s.source && !furnitureSection.dataset.sourceMode) {furnitureSection.open=true;furnitureSection.dataset.sourceMode='true';}
    openingSection.hidden=Boolean(s.source)||!openings.length;recordsSection.hidden=Boolean(s.source);
    const instances=s.design.instances.filter(i=>!view||i.roomId===view);
    const allAssets=s.catalog?.assets??[];
    const assets=model.placementValidationVersion===1 ? allAssets.filter(row=>row.placementEnvelope) : allAssets;
    const names=new Map(allAssets.map(asset=>[asset.id,asset.name]));
    const labels=instances.map(item=>item.name??names.get(item.assetRevision)??item.id);
    const counts=new Map();
    for(const name of labels) counts.set(name,(counts.get(name)??0)+1);
    const ordinals=new Map();
    const targets=instances.map((item,index)=>{
      const name=labels[index];
      if(counts.get(name)===1) return {...item,name};
      const number=(ordinals.get(name)??0)+1;
      ordinals.set(name,number);
      return {...item,name:name+' '+number};
    });
    choices(place.target,assets);choices(move.target,targets);choices(move.room,model.rooms);choices(place.room,model.rooms);choices(room,model.rooms);
    if (view && selectedRoom!==view) {place.room.value=view;room.value=view;}
    selectedRoom=view;
    place.f.hidden=!assets.length;move.f.hidden=!instances.length;furnitureSection.hidden=!assets.length&&!instances.length;
    loadPose();
  }
  refresh();return {refresh,dispose(){cancelPick?.();root.remove();}};
}
