import {levelWallData} from '../preview/review-geometry.mjs';

// The sample is a single rectangular floor. Use the outside wall faces that
// bound its plan, in the same millimetres, even while orbiting in perspective.
export function apartmentDimensions(host, stage, state) {
  const {solids}=levelWallData(state,state.model.levels[0].id);
  const points=solids.flatMap(s=>s.polygon);
  const xs=points.map(p=>p[0]), ys=points.map(p=>p[1]);
  const x0=Math.min(...xs), x1=Math.max(...xs), y0=Math.min(...ys), y1=Math.max(...ys);
  const top=Math.max(...state.model.walls.map(w=>w.heightMm))/1000;
  const corners=[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  function make(parent, name) {
    const node=document.createElementNS('http://www.w3.org/2000/svg',name);
    parent.append(node);
    return node;
  }
  const svg=make(host,'svg');
  svg.setAttribute('class','dimensions');
  svg.setAttribute('aria-hidden','true');
  const edges=corners.map(([x,y],i)=>{
    const [u,v]=corners[(i+1)%4];
    const group=make(svg,'g'), lines=make(group,'path'), ticks=make(group,'path'), label=make(group,'text');
    label.textContent=Math.hypot(x-u,y-v)+' mm';
    label.setAttribute('dy','.34em');
    return (rect,[cx,cy,cz])=>{
      // Measure the two edges nearest the camera. If it is above the
      // footprint, use the top edge so the line stays outside the walls.
      const east=cx*1000>(x0+x1)/2, south=-cz*1000<(y0+y1)/2;
      const visible=cy>top && [south,east,!south,!east][i];
      const outside=[-cz*1000<y0,cx*1000>x1,-cz*1000>y1,cx*1000<x0][i];
      const height=outside?0:top;
      const a=visible && stage.project([x/1000,height,-y/1000]);
      const b=visible && stage.project([u/1000,height,-v/1000]);
      const length=a && b && Math.hypot(b.x-a.x,b.y-a.y);
      if(!length || length<96) {
        group.setAttribute('visibility','hidden');
        return;
      }
      const angle=Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI;
      const d=Math.min(34,Math.max(16,rect.width*.05));
      const gap=rect.width<480?30:36;
      group.removeAttribute('visibility');
      group.setAttribute('transform',`translate(${a.x-rect.left} ${a.y-rect.top}) rotate(${angle})`);
      lines.setAttribute('d',`M0 4V${d+6}M${length} 4V${d+6}M-5 ${d}H${length/2-gap}M${length/2+gap} ${d}H${length+5}`);
      ticks.setAttribute('d',`M-3 ${d+3}l6 -6M${length-3} ${d+3}l6 -6`);
      label.setAttribute('transform',`translate(${length/2} ${d}) rotate(${Math.abs(angle)>90?180:0})`);
    };
  });
  function draw() {
    const hidden=stage.isWalking || host.dataset.reviewScope!=='house';
    svg.toggleAttribute('hidden',hidden);
    if(hidden)return;
    const rect=host.getBoundingClientRect(), {position}=stage.readPose();
    for(const edge of edges)edge(rect,position);
  }
  draw();
  const stop=stage.onFrame(draw);
  return ()=>{stop();svg.remove();};
}
