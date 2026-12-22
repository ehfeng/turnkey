import {footprintDimensions,reviewLengths} from './review-geometry.mjs';
import {createReviewImport} from './review-import.mjs';
import {addShortcut,keyHint,setShortcutActive,shortcutHelp,shortcutKeys} from './keyboard-hints.mjs';
import {shortcuts} from './keyboard-shortcuts.mjs';

function node(tag,text,cls) {
  const el=document.createElement(tag);
  if(text)el.textContent=text;
  if(cls)el.className=cls;
  return el;
}
function button(text,action,cls) {
  const b=node('button',text,cls);
  b.type='button';
  b.onclick=action;
  return b;
}
function label(text,control) {
  const el=node('label',text);
  el.append(control);
  return el;
}

export function createFurniturePanel({host,tools,state,lengthUnit,onImport,act}) {
  const panel=node('section',null,'review-layout');
  panel.setAttribute('aria-label','Furniture layout');
  panel.hidden=true;
  host.append(panel);
  const toggle=button('Furniture',()=>act('toggle'));
  toggle.setAttribute('aria-expanded','false');
  tools.append(toggle);
  const top=node('div',null,'layout-row'), close=button('×',()=>act('close'),'layout-close');
  close.setAttribute('aria-label','Close furniture');
  const count=node('span',null,'layout-count');
  top.append(node('strong','Furniture'),count,close);

  const destination=node('select');
  destination.setAttribute('aria-label','Placement room');
  destination.append(new Option('Choose a room',''),...state.model.rooms.map(r=>new Option(r.name||r.id,r.id)));
  destination.onchange=()=>act('room',destination.value);
  const library=node('div',null,'layout-library');
  const search=node('input');
  search.type='search';
  search.placeholder='Search library';
  search.setAttribute('aria-label','Search furniture library');
  const libraryTitle=node('strong','Library','layout-label');
  const {dimension}=reviewLengths(lengthUnit??state.review?.lengthUnit);
  const name=asset=>asset.name||asset.label||asset.id;
  let lastAssets,roomId;
  function listProducts() {
    const query=search.value.trim().toLowerCase();
    libraryTitle.textContent='Library · '+lastAssets.length;
    library.replaceChildren();
    for(const asset of lastAssets) {
      if(!name(asset).toLowerCase().includes(query))continue;
      const entry=button(null,()=>act('place',asset.id),'layout-product');
      entry.setAttribute('aria-label','Place '+name(asset));
      entry.disabled=!roomId;
      entry.dataset.assetId=asset.id;
      const {widthMm:w,depthMm:d}=footprintDimensions(asset)??{};
      const icon=node('span',null,'layout-footprint');
      icon.setAttribute('aria-hidden','true');
      const box=node('span');
      if(w>0&&d>0) {
        box.style.width=100*w/Math.max(w,d)+'%';
        box.style.height=100*d/Math.max(w,d)+'%';
      }
      icon.append(box);
      const text=node('span',name(asset));
      if(w>0&&d>0)text.append(node('small',dimension(w)+' × '+dimension(d)));
      entry.append(icon,text);
      library.append(entry);
    }
    if(!library.children.length)library.append(node('span',query?'No matching products.':'Import a product to start.'));
  }
  search.oninput=listProducts;
  const add=node('details');
  add.append(node('summary','Import product'),createReviewImport({onImport}));
  const placed=node('div',null,'layout-placed'),items=node('select');
  items.onchange=()=>act('select',items.value);
  const commands=node('div',null,'layout-row'),move=button('Move',()=>act('move'));
  commands.append(move,button('Duplicate',()=>act('duplicate')),button('Remove',()=>act('remove')));
  placed.append(label('Placed item',items),commands);

  const options=node('details'),alternative=node('input'),sharing=node('input');
  alternative.maxLength=120;
  alternative.placeholder='Use current branch';
  sharing.type='checkbox';
  const shareLabel=label('',sharing);
  shareLabel.append('Share layout draft with this review');
  options.append(node('summary','Layout options'),label('Save as alternative',alternative),shareLabel);
  const agent=node('span','WebMCP · Shared undo','layout-agent');
  agent.hidden=true;
  agent.title='A connected browser agent can read and edit this draft while Furniture is open. Only Save layout publishes it.';
  const decisions=node('div',null,'layout-decisions');
  decisions.hidden=true;
  decisions.append(node('span','Your layout and the shared draft differ.'),
    button('Keep my draft',()=>act('keep')),button('Use shared draft',()=>act('accept')));
  const content=node('div',null,'layout-content');
  content.append(destination,libraryTitle,search,library,add,placed,options,agent);
  const status=node('output');
  status.setAttribute('aria-live','polite');
  const keys=node('div',null,'layout-keys tk-hint-group');
  keys.setAttribute('role','note');
  const actions=node('div',null,'layout-row layout-actions');
  const undo=button('Undo',()=>act('undo')), redo=button('Redo',()=>act('redo'));
  addShortcut(undo,'furniture.undo');
  addShortcut(redo,'furniture.redo');
  const save=button('Save layout',()=>act('save'),'layout-save');
  actions.append(undo,redo,save);
  panel.append(top,content,decisions,status,actions,keys);

  function showHints(mode) {
    const hints=[];
    // The history shortcuts pause until placement ends.
    for(const button of [undo,redo])setShortcutActive(button,!mode||mode==='selection');
    if(mode==='selection') {
      hints.push('furniture.nudge','furniture.fine','furniture.rotate','furniture.reverse');
    } else if(mode) {
      if(mode==='place'||mode==='rotate')hints.push('furniture.snap');
      hints.push('furniture.cancel');
    }
    if(hints.length) {
      keys.setAttribute('aria-label',hints.map(id=>shortcuts[id].label+' with '+shortcuts[id].keys).join('. '));
      panel.setAttribute('aria-keyshortcuts',hints.map(id=>shortcutKeys(id)).join(' '));
    } else {
      keys.removeAttribute('aria-label');
      panel.removeAttribute('aria-keyshortcuts');
    }
    keys.replaceChildren(...hints.map(id=>keyHint(id)));
    // The native Placed item select uses its arrows for choosing a piece.
    shortcutHelp(move,hints);
    shortcutHelp(status,hints);
    shortcutHelp(toggle,hints);
  }

  function refresh(room,selectedId) {
    const assets=state.catalog.assets;
    const changed=assets.length!==lastAssets?.length || assets.some((a,i)=>a!==lastAssets[i]);
    const switchRoom=roomId!==room?.id;
    roomId=room?.id;
    destination.value=roomId??'';
    destination.hidden=Boolean(roomId);
    if(changed||switchRoom) {
      lastAssets=assets;
      search.hidden=assets.length<=6;
      if(search.hidden)search.value='';
      listProducts();
    }
    const copies=state.design.instances.filter(i=>i.roomId===roomId);
    const names=new Map(assets.map(a=>[a.id,name(a)]));
    const indexes=new Map();
    items.replaceChildren(new Option('Select a piece',''));
    for(const item of copies) {
      const text=item.name||names.get(item.assetRevision)||item.id;
      const index=(indexes.get(text)??0)+1;
      indexes.set(text,index);
      items.add(new Option(text+(index>1?' ('+index+')':'')+' · '+Number(item.yawDeg.toFixed(1))+'°',item.id));
    }
    placed.hidden=!copies.length;
    select(selectedId);
  }
  function select(id) {
    items.value=id??'';
    if(!items.value)items.value='';
    for(const b of commands.children)b.disabled=!items.value;
  }
  function update({busy,changes,previous,next}) {
    panel.toggleAttribute('inert',busy);
    if(busy)panel.setAttribute('aria-busy','true');
    else panel.removeAttribute('aria-busy');
    toggle.setAttribute('aria-expanded',String(!panel.hidden));
    count.textContent=changes?changes+' unsaved':'Local draft';
    toggle.textContent=panel.hidden&&changes?'Furniture · '+changes+' unsaved':'Furniture';
    undo.disabled=!previous;
    redo.disabled=!next;
    save.disabled=!changes;
    undo.setAttribute('aria-description',previous?.source==='agent'?'Undo agent edits':'Undo last change');
    redo.setAttribute('aria-description',next?.source==='agent'?'Redo agent edits':'Redo last change');
  }
  return {panel,toggle,status,showHints,refresh,select,items,update,alternative,sharing,agent,add,search,decisions};
}
