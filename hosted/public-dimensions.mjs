import * as T from 'three';

// Measure the interior faces, with witness lines outside the cutaway. Project
// the endpoints with the room camera so rotation never changes the readout.
export function roomDimensions(svg) {
  const make = (name, parent, attrs = {}) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
    parent.append(node);
    return node;
  };
  function span(a,b) {
    const group=make('g',svg,{class:'tk-dimension'});
    const lines=make('path',group);
    const ticks=make('path',group,{class:'ticks'});
    const label=make('text',group);
    label.textContent=Math.round(a.distanceTo(b)*1000);
    return (camera,width,height)=>{
      const project=v=>{
        const p=v.clone().project(camera);
        return [(p.x+1)*width/2,(1-p.y)*height/2];
      };
      const [x,y]=project(a),[endX,endY]=project(b);
      const dx=endX-x,dy=endY-y,length=Math.hypot(dx,dy);
      // A dimension seen almost end-on is too foreshortened to label.
      if(length<70) { group.setAttribute('visibility','hidden'); return; }
      group.removeAttribute('visibility');
      const angle=Math.atan2(dy,dx)*180/Math.PI;
      const offset=Math.min(32,Math.max(17,width*.052));
      group.setAttribute('transform',`translate(${x} ${y}) rotate(${angle})`);
      lines.setAttribute('d',`M0 4V${offset+7}M${length} 4V${offset+7}M-6 ${offset}h${length+12}`);
      ticks.setAttribute('d',`M-3 ${offset+3}l6 -6M${length-3} ${offset+3}l6 -6`);
      label.setAttribute('transform',`translate(${length/2} ${offset}) rotate(${angle>89?180:0})`);
      label.setAttribute('dy','.34em');
    };
  }
  const left=new T.Vector3(-2.7,-.21,2.1),corner=new T.Vector3(2.7,-.21,2.1);
  const measures=[
    span(left,corner),span(corner,new T.Vector3(2.7,-.21,-2.1)),
    span(new T.Vector3(-2.85,2.76,2.1),new T.Vector3(-2.85,0,2.1)),
  ];
  const plan=svg.querySelector('.measured-plan');
  return (camera,w,h,overhead,layout)=>{
    if(overhead) {
      const origin=new T.Vector3().project(camera);
      // The plan is drawn in centimetres. In this view the Z axis points down.
      const pixelsPerCm=w/(camera.right-camera.left)/100;
      plan.setAttribute('transform',`translate(${(origin.x+1)*w/2} ${(1-origin.y)*h/2}) scale(${pixelsPerCm})`);
      plan.dataset.layoutIndex=String(layout);
    } else {
      delete plan.dataset.layoutIndex;
    }
    measures.forEach(draw=>draw(camera,w,h));
  };
}
