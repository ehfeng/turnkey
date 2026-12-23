import {keyPlan} from './public-layouts.mjs';

function demo() {
  return `<figure class="drawing" aria-label="Interactive apartment demo" data-drawing-board>
    <figcaption>
      <span class="sheet-id" aria-hidden="true">01</span>
      <span>Sample apartment</span>
      <small>1 bedroom</small>
    </figcaption>
    <div class="scene">
      <img width="1500" height="1200" src="/app/living-room.jpg" fetchpriority="high"
        alt="One-bedroom apartment with an open kitchen and the sofa facing the TV">
      <div class="sample-viewer" aria-label="Apartment viewer" role="region" tabindex="-1" data-drawing-board inert></div>
    </div>
    <span class="sr-only" role="status">Sofa facing the TV.</span>
  </figure>`;
}

export function homeContent(login) {
  return `<section class="hero wrap" id="demo" aria-labelledby="home-title">
  <div class="intro">
    <h1 id="home-title">Can we see it with the other tile?</h1>
    <p>Plan your renovation in 3D.</p>
    <div class="actions">
      <a class="primary" id="google-login" rel="nofollow" href="${login}">Continue with Google</a>
      <button type="button" class="secondary" data-move-sofa hidden>Move the sofa</button>
    </div>
  </div>
  ${demo()}
  <div class="demo-tools switch" role="group" aria-label="Furniture layout" hidden>
    <div class="layout-heading">Compare layouts <span>Living room</span></div>
    <div class="key-plans">
      ${[0,1].map(i=>`<button type="button" data-layout="${i}" aria-pressed="${i===0}">
        ${keyPlan(i)}<span>Layout ${i?'B':'A'}</span>
      </button>`).join('')}
    </div>
  </div>
</section>`;
}
