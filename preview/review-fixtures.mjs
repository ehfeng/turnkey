// Fixture paths are relative to a single verified, content-addressed Three.js asset.
// They never address a generated wall or another asset in the assembly.
import { Color, Quaternion, Raycaster, Vector3 } from 'three';

const finiteVector = (v, n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
function findPart(root, path) {
  if (!Array.isArray(path) || !path.every(i => Number.isSafeInteger(i) && i >= 0)) return null;
  return path.reduce((node, i) => node?.children[i], root);
}

export function bindReviewFixtures(root, descriptors = {}) {
  const fixtures = [], targets = new Map(), cleanups = [];
  root.traverse(owner => {
    const source = owner.userData.reviewFixtureAsset;
    if (!source || !Array.isArray(descriptors?.[source])) return;
    const entity = owner.parent?.userData.entityId;
    for (const entry of descriptors[source]) {
      if (!entry.id || typeof entry.label !== 'string') continue;
      const surfaces = (entry.targets ?? []).map(path => findPart(owner, path));
      if (!surfaces.length || surfaces.some(node => !node)) continue;
      const id = [entity, entry.id].join('/');
      let fixture;
      if (entry.kind === 'door') {
        const tracks = (entry.tracks ?? []).map(track => {
          const node = findPart(owner, track.path);
          if (!node || ![track.closed, track.open].every(pose => finiteVector(pose, 7))) return null;
          const pose = row => ({ position: new Vector3(...row.slice(0,3)), rotation: new Quaternion(...row.slice(3)).normalize() });
          return { node, closed: pose(track.closed), open: pose(track.open),
            range: finiteVector(track.range,2) && track.range[0] < track.range[1] ? track.range : [0,1] };
        });
        if (!tracks.length || tracks.some(track => !track)) continue;
        const ends = (entry.endStates ?? []).map(record => ({...record,node:findPart(owner,record.path)}));
        if(ends.some(record=>!record.node))continue;
        fixture = { id, label:entry.label, kind:'door', progress:entry.initial ?? 0, apply(progress) {
          for (const {node, closed, open, range} of tracks) {
            const t = Math.max(0, Math.min(1, (progress - range[0])/(range[1]-range[0])));
            node.position.lerpVectors(closed.position, open.position, t);
            node.quaternion.slerpQuaternions(closed.rotation, open.rotation, t);
            node.updateMatrix();
          }
          for (const {node,closed,open} of ends) {
            const [layers,visible] = progress===1 ? open : closed;
            node.layers.mask = layers;
            node.visible = visible;
          }
        } };
      } else if (entry.kind === 'light') {
        const lights = (entry.lights ?? []).map(path => findPart(owner,path));
        if (!lights.length || lights.some(node => !node?.isLight)) continue;
        const effects = (entry.effects ?? []).map(path => findPart(owner,path)).filter(Boolean);
        const emitters = [];
        for(const record of entry.emitters ?? []) {
          const mesh = findPart(owner, record.path);
          if(!mesh?.material?.emissive || !Number.isFinite(record.intensity))continue;
          const original = mesh.material, material = original.clone();
          mesh.material = material;
          emitters.push({mesh, material, intensity:record.intensity});
          cleanups.push(()=>{if(mesh.material===material)mesh.material=original;material.dispose();});
        }
        fixture = { id, kind:'light', label:entry.label, progress:0, apply(value) {
          for (const light of lights) light.visible = Boolean(value);
          for (const effect of effects) effect.visible = Boolean(value);
          for(const {mesh,material,intensity} of emitters) {
            material.emissiveIntensity = value ? intensity : 0;
            if(mesh.material?.emissive)mesh.material.emissiveIntensity=material.emissiveIntensity;
          }
        } };
      } else continue;
      fixtures.push(fixture);
      for (const target of surfaces) targets.set(target,fixture);
    }
  });
  return {fixtures, targets, dispose(){for(const cleanup of cleanups)cleanup();}};
}

export function createReviewFixtures({canvas, getRoot, getCamera, enabled, isHidden, invalidate, panel}) {
  const doc = canvas.ownerDocument;
  const ray = new Raycaster();
  let data = {fixtures:[],targets:new Map()}, gesture, claimed = false, frame, disposed = false;
  const choices = new Map(), buttons = new Map();
  const menu = doc.createElement('details'), summary = doc.createElement('summary'), list = doc.createElement('div');
  menu.className = 'review-fixtures';
  menu.hidden = true;
  summary.textContent = 'Doors and lights';
  menu.append(summary, list);
  panel.append(menu);
  let allButton, clearHover, claimTimer;
  const blue = new Color('#88cfff');
  function hover(fixture) {
    if ((clearHover?.fixture ?? null)===(fixture ?? null)) return;
    clearHover?.();clearHover=undefined;
    canvas.classList.toggle('review-fixture-hover',Boolean(fixture));
    if(!fixture){invalidate();return;}
    const resets=[],installed=new Set();
    for(const [part,owner] of data.targets) {
      if(owner!==fixture)continue;
      part.traverse(node=>{
        if(!node.isMesh || installed.has(node))return;
        installed.add(node);
        const before=node.onBeforeRender,after=node.onAfterRender, saved=new Color();
        node.onBeforeRender=function(...args){before.apply(this,args);const m=args[4];if(m.color){saved.copy(m.color);m.color.lerp(blue,.4);}};
        node.onAfterRender=function(...args){const m=args[4];if(m.color)m.color.copy(saved);after.apply(this,args);};
        resets.push(()=>{node.onBeforeRender=before;node.onAfterRender=after;});
      });
    }
    clearHover=()=>{for(const reset of resets)reset();};clearHover.fixture=fixture;invalidate();
  }
  function updateButtons() {
    for (const fixture of data.fixtures) {
      const on = (fixture.target ?? fixture.progress) >= .5;
      const button = buttons.get(fixture);
      button.textContent = (fixture.kind==='door' ? (on?'Close ':'Open ') : (on?'Turn off ':'Turn on '))+fixture.label;
      button.setAttribute('aria-pressed', String(on));
    }
    if (allButton) {
      const on = data.fixtures.filter(f=>f.kind==='light').every(f=>f.progress);
      allButton.textContent = on ? 'Turn all fixture lights off' : 'Turn all fixture lights on';
      allButton.setAttribute('aria-pressed',String(on));
    }
  }
  function step(time) {
    frame = undefined;
    let moving = false;
    for (const f of data.fixtures) {
      if (f.target == null || f.progress === f.target) continue;
      const distance = Math.min(1,Math.max(0,(time - f.started)/450));
      f.progress = f.start+(f.target-f.start)*(distance*distance*(3-2*distance));
      if (distance===1) f.progress=f.target;
      f.apply(f.progress);
      moving ||= distance<1;
    }
    if (moving) frame=doc.defaultView.requestAnimationFrame(step);
    invalidate();
  }
  function set(f,to) {
    choices.set(f.id,to);
    f.target=to;
    if (f.kind==='light' || doc.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      f.progress=to; f.apply(to); invalidate();
    } else {
      f.start=f.progress; f.started=doc.defaultView.performance.now();
      if (frame===undefined) frame=doc.defaultView.requestAnimationFrame(step);
    }
    updateButtons();
  }
  const toggle = f => set(f,(f.target ?? f.progress)>=.5?0:1);
  function target(event) {
    if (!enabled() || event.target!==canvas || !data.targets.size) return null;
    const rect=canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    ray.setFromCamera({x:(event.clientX-rect.left)*2/rect.width-1,y:1-(event.clientY-rect.top)*2/rect.height},getCamera());
    // Most of the house isn't a fixture. Only look for occluders in front of one.
    if (!ray.intersectObjects([...data.targets.keys()],true).length) return null;
    for (const hit of ray.intersectObject(getRoot(),true)) {
      const material=Array.isArray(hit.object.material)?hit.object.material[hit.face?.materialIndex]:hit.object.material;
      if (!hit.object.isMesh || !material?.visible || material.colorWrite===false ||
          (material.transparent && material.opacity<=.05) || isHidden(hit.object, hit.point)) continue;
      let fixture;
      let hidden=false;
      for(let n=hit.object;n;n=n.parent) {
        if(!n.visible || n.userData.reviewLabel){hidden=true;break;}
        fixture ||= data.targets.get(n);
      }
      if (hidden) continue;
      return fixture ?? null;
    }
    return null;
  }
  const modified = e => e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;
  function down(e) {
    gesture=undefined;
    if (!e.isPrimary || e.button!==0 || modified(e)) return;
    const fixture=target(e);
    if(fixture) gesture={id:e.pointerId,x:e.clientX,y:e.clientY,fixture};
  }
  function move(e) {
    if (gesture && (Math.hypot(e.clientX-gesture.x,e.clientY-gesture.y)>5 || e.pointerId!==gesture.id)) gesture=undefined;
    if(e.target===canvas && !e.buttons && e.pointerType!=='touch') hover(target(e));
  }
  function cancel() {gesture=undefined;}
  function up(e) {
    const tap=gesture; gesture=undefined;
    if(!tap || e.pointerId!==tap.id || e.button!==0 || modified(e) ||
       Math.hypot(e.clientX-tap.x,e.clientY-tap.y)>5 || target(e)!==tap.fixture) return;
    claimed=true;
    clearTimeout(claimTimer);claimTimer=setTimeout(()=>{claimed=false;},0);
    toggle(tap.fixture);
  }
  const listeners=[['pointerdown',down],['pointermove',move],['pointerup',up],['pointercancel',cancel],['pointerout',e=>{if(e.target===canvas)hover(null);}]];
  for(const [type,fn] of listeners) doc.addEventListener(type,fn,true);
  return {
    get claimed(){return claimed;},
    detach() {
      clearHover?.();clearHover=undefined;canvas.classList.remove('review-fixture-hover');
      if(frame!==undefined){doc.defaultView.cancelAnimationFrame(frame);frame=undefined;}
      data.dispose?.();data={fixtures:[],targets:new Map()};cancel();
      menu.hidden=true;list.replaceChildren();buttons.clear();allButton=undefined;
    },
    attach(root,descriptors) {
      if(disposed) return;
      cancel();
      data=bindReviewFixtures(root,descriptors);
      list.replaceChildren(); buttons.clear(); allButton=undefined;
      const lights=data.fixtures.filter(f=>f.kind==='light');
      if(lights.length){
        allButton=doc.createElement('button'); allButton.type='button';
        allButton.addEventListener('click',()=>{const value=lights.some(f=>!f.progress)?1:0;for(const f of lights)set(f,value);});
        list.append(allButton);
      }
      for(const f of data.fixtures) {
        f.progress=choices.get(f.id) ?? f.progress; f.apply(f.progress);
        const button=doc.createElement('button'); button.type='button'; button.addEventListener('click',()=>toggle(f));
        list.append(button); buttons.set(f,button);
      }
      menu.hidden=!data.fixtures.length;updateButtons();
    },
    dispose() {
      disposed=true;this.detach();clearTimeout(claimTimer);
      for(const [type,fn] of listeners) doc.removeEventListener(type,fn,true);
      menu.remove();choices.clear();
    }
  };
}
