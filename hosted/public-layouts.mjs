// Metres from the centre of the sample room. Both the key plans and the
// interactive cutaway use these placements (x, z, rotation around y).
export const layouts = [
  {sofa:[-.459,-1.429], rug:[-.07,.105], table:[-.196,-.022], chair:[-1.863,.725,2.084], stool:[1.345,.633]},
  {sofa:[-2.018,.307,Math.PI/2], rug:[-.44,.025,Math.PI/2], table:[-.702,.296,Math.PI/2], chair:[.227,-1.298,-.481], stool:[.956,.729]},
];

function place([x,z,angle=0],shape) {
  return `<g transform="translate(${x*100} ${z*100}) rotate(${-angle*180/Math.PI})">${shape}</g>`;
}

export function keyPlan(layout) {
  return `<svg aria-hidden="true" viewBox="-293 -233 576 456" fill="none" stroke="currentColor" stroke-width="5">
    <path stroke-width="15" d="M-277 212v-75m0-274v-80h549"/>
    <path stroke-width="3" d="M-270-137v274h-14v-274zm-7 0v274M270-210v420h-540"/>
    <path d="M134-204h119v40H134zM194-204v40"/>
    <circle cx="121" cy="-129" r="23"/><circle cx="-216" cy="-158" r="35"/>
    ${place(layout.rug,'<rect x="-165" y="-117" width="330" height="234" stroke-width="3" stroke-dasharray="13 8"/>')}
    ${place(layout.sofa,'<rect x="-135" y="-49" width="270" height="98" rx="10" fill="currentColor" fill-opacity=".14"/><path d="M-109 49v-72h218v72M0-23v72"/>')}
    ${place(layout.chair,'<rect x="-46" y="-44" width="92" height="88" rx="6"/><path d="M-36 44v-63h72v63"/>')}
    ${place(layout.table,'<ellipse rx="70" ry="44"/><path d="M-40-8h30v20h-30z"/>')}
    ${place(layout.stool,'<circle r="40"/>')}
  </svg>`;
}

// Detailed overhead linework for the same measured layout as the small keys.
// The enclosing group is registered to the camera when it reaches plan view.
export function measuredPlan() {
  return `<g class="measured-plan" stroke="currentColor" stroke-width="1.35" fill="var(--paper)">
    <defs>
      <pattern id="boards" width="150" height="40" patternUnits="userSpaceOnUse">
        <path d="M0 0h150M0 20h150M62 0v20m72 0v20" fill="none" stroke="var(--linen)" stroke-width=".8"/>
      </pattern>
      <pattern id="rug-weave" width="9" height="9" patternUnits="userSpaceOnUse">
        <path d="M0 0l9 9" stroke="var(--linen)" stroke-width=".8"/>
      </pattern>
    </defs>
    <path d="M-270-210h540v420h-540z"/><path fill="url(#boards)" d="M-270-210h540v420h-540z"/>
    <path fill="currentColor" d="M-285 210v-73h15v73zM-285-137v-88h555v15h-540v73z"/>
    <path d="M-286-137h20v274h-20zM-281-137v274m9 0v-274m-9 92h9m0 90h-9"/>
    <rect x="131" y="-205" width="123" height="41"/><path d="M135-201h115v32H135zM192-201v32"/>
    <circle cx="121" cy="-129" r="34"/><circle cx="121" cy="-129" r="22"/><circle cx="121" cy="-129" r="2"/>
    <g transform="translate(-215 -157)">
      <circle r="24"/>
      ${Array.from({length:11},(_,i)=>`<path transform="rotate(${i*137}) scale(${.65+(i%4)*.12})" d="M0 0Q-24-21 0-48Q20-29 0 0Z M0 0v-38"/>`).join('')}
    </g>
    ${layouts.map((layout,index)=>`<g class="option-${index}">
      ${place(layout.rug,'<rect x="-165" y="-117" width="330" height="234"/><rect x="-160" y="-112" width="320" height="224" fill="url(#rug-weave)"/>')}
      ${place(layout.sofa,`<g stroke="var(--terracotta)" fill="#F6E2D3" stroke-width="1.85">
        <rect x="-135" y="-49" width="270" height="98" rx="8"/>
        <rect x="-107" y="-22" width="106" height="70" rx="6"/><rect x="1" y="-22" width="106" height="70" rx="6"/>
        <path d="M-108 46v-74h216v74M0-28v-16"/>
        <rect x="-88" y="-10" width="42" height="27" rx="4" transform="rotate(14 -67 3)"/>
        <rect x="48" y="-12" width="42" height="27" rx="4" transform="rotate(-15 69 1)"/>
      </g>`)}
      ${place(layout.table,'<ellipse rx="70" ry="44"/><ellipse rx="66" ry="40"/><path d="M-40-8h30v20h-30z"/><circle cx="25" cy="9" r="11"/>')}
      ${place(layout.stool,'<circle r="40"/><circle r="36"/>')}
      ${place(layout.chair,'<rect x="-46" y="-44" width="92" height="88" rx="6"/><rect x="-37" y="-17" width="74" height="60" rx="5"/><path d="M-37 38v-77h74v77"/>')}
    </g>`).join('')}
  </g>`;
}
