import {keyPlan} from './public-layouts.mjs';

const layouts = [
  {name:'Fireside', description:'A sofa and armchair flank a coffee table by the hearth.', action:'Make room for the Fellowship'},
  {name:'Table for eight', description:'Eight chairs surround a round dining table by the hearth.', action:'Bring back the sofa'},
];

function demo() {
  return `<figure class="drawing" aria-label="Interactive Mallorn House demo" data-drawing-board>
    <figcaption>
      <span>Mallorn House</span>
      <small>3 levels</small>
    </figcaption>
    <div class="scene">
      <img width="1500" height="1200" src="/app/living-room.jpg" fetchpriority="high"
        alt="Mallorn House wraps three levels and a winding stair around an ancient tree. ${layouts[0].description}">
      <div class="sample-viewer" aria-label="Mallorn House viewer" role="region" tabindex="-1" data-drawing-board inert></div>
    </div>
    <span class="sr-only" role="status">${layouts[0].description}</span>
  </figure>`;
}

export function homeContent(login) {
  return `<section class="hero wrap" id="demo" aria-labelledby="home-title">
  <div class="intro">
    <h1 id="home-title">One room to seat them all.</h1>
    <p>Try new layouts in 3D before you move a single chair.</p>
    <a class="primary" id="google-login" rel="nofollow" href="${login}">Continue with Google</a>
  </div>
  ${demo()}
  <div class="demo-tools switch" role="group" aria-label="Furniture layout" hidden>
    <div class="layout-heading">Compare layouts <span>Living room</span></div>
    <div class="key-plans">
      ${layouts.map(({name,description,action},i)=>`<button type="button" data-layout="${i}"
        data-description="${description}" data-action="${action}" aria-pressed="${i===0}">
        ${keyPlan(i)}<span>${name}</span>
      </button>`).join('')}
    </div>
    <button type="button" class="secondary" data-swap-layout>${layouts[0].action}</button>
  </div>
</section>`;
}
