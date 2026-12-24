import {keyPlan} from './public-layouts.mjs';
import {projectBrand} from '../shared/browser-brand.mjs';

export const mallornPath = '/projects/mallorn-house';

const layouts = [
  {name:'Fireside', description:'A sofa and armchair flank a coffee table by the hearth.', action:'Make room for the Fellowship'},
  {name:'Table for eight', description:'Eight chairs surround a round dining table by the hearth.', action:'Bring back the sofa'},
];

function layoutButtons(withPlans) {
  return layouts.map(({name,description,action},i)=>`<button type="button" data-layout="${i}"
    data-description="${description}" data-action="${action}" aria-pressed="${i===0}">
    ${withPlans ? keyPlan(i) : ''}<span>${name}</span>
  </button>`).join('');
}

const poster = `<img class="project-poster" width="1500" height="1200" src="/app/living-room.jpg" fetchpriority="high"
  alt="Mallorn House wraps three levels and a winding stair around an ancient tree. ${layouts[0].description}">`;

export function projectContent(copyLayout) {
  return `<header class="house-header review-header">${projectBrand}
  <div class="house-project"><div class="house-title">
    <h1>Mallorn House</h1>
    <div class="house-record">Public project · 3 levels</div>
  </div></div>
  <div id="review-tools" class="switch" role="group" aria-label="Furniture layout" hidden>
    ${layoutButtons(false)}
  </div>
  ${copyLayout ? `<a class="copy-project" href="/new?template=mallorn-house&amp;layout=${copyLayout}">
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <rect x="6.5" y="6.5" width="11" height="11" rx="1.5"/><path d="M3.5 13H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v.5"/>
    </svg>Make a copy</a>` : ''}
</header>
<main id="review-stage" data-drawing-board aria-label="Mallorn House viewer" tabindex="-1" inert></main>
${poster}`;
}

function demo() {
  return `<figure class="drawing" aria-label="Interactive Mallorn House demo" data-drawing-board>
    <figcaption>
      <span>Mallorn House</span>
      <small>3 levels</small>
    </figcaption>
    <div class="scene">
      ${poster}
      <div class="sample-viewer" aria-label="Mallorn House viewer" role="region" tabindex="-1" data-drawing-board inert></div>
      <a class="project-link" href="${mallornPath}">Open project<span class="sr-only"> for Mallorn House</span><span aria-hidden="true">↗</span></a>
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
    <div class="key-plans">${layoutButtons(true)}</div>
    <button type="button" class="secondary" data-swap-layout>${layouts[0].action}</button>
  </div>
</section>`;
}
