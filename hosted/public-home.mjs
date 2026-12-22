import {keyPlan} from './public-layouts.mjs';

// Small inline drawings keep the steps visible before the interactive scene loads.
function drawing(content) {
  return `<svg viewBox="0 0 100 68" width="100" height="68" aria-hidden="true"
    fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="miter">${content}</svg>`;
}

const plan = drawing(`<path fill="none" d="M12 10h68v42H12z"/>
  <path d="M44 10v14m0 12v16m0-24h36M31 10v5h-9v-5M50 52V42a10 10 0 0 1 10 10M12 5h68M12 3v4m68-4v4M6 10v42M4 10h4M4 52h4"/>
  <path fill="var(--paper)" d="m62 55 24-25 5 5-24 25-9 3z"/><path d="m62 55 5 5m15-26 5 5"/>`);
const sofa = drawing(`<path fill="none" d="M17 36V22a6 6 0 0 1 6-6h48a6 6 0 0 1 6 6v14l-6 14H22Z"/>
  <path d="M47 17v20M24 42v-3a4 4 0 0 1 4-4h38a4 4 0 0 1 4 4v3"/>
  <path fill="var(--paper)" d="M12 33a6 6 0 0 1 12 0v9h46v-9a6 6 0 0 1 12 0v15a4 4 0 0 1-4 4H16a4 4 0 0 1-4-4Z"/>
  <path d="M18 52v5m58-5v5M5 59h84M62 8h30m-4-4 4 4-4 4M66 4l-4 4 4 4"/>`);
const options = drawing(`<path fill="none" d="M7 12h51v37H7z"/><path d="M15 20h25v9H15zM15 36h7v6h-7z"/>
  <path fill="var(--paper)" d="M34 22h51v36H34z"/><path d="M42 30h9v20h-9zM58 35h7v10h-7zM72 30h6v7h-6z"/>
  <circle cx="83" cy="51" r="11" fill="var(--terracotta)"/><path stroke="var(--parchment)" d="m78 51 3.5 3.5 6-7"/>`);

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
    <h1 id="home-title">Your home, <br>to scale.</h1>
    <p>Start with a floor plan or measurements. Work with ChatGPT or Claude to place furniture, check clearances and walk through your rooms in 3D.</p>
    <div class="actions">
      <a class="primary" id="google-login" rel="nofollow" href="${login}">Continue with Google <span aria-hidden="true">↗</span></a>
      <a class="secondary" href="#demo">Try the demo <span aria-hidden="true">↙</span></a>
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
</section>
<section id="how-it-works" class="wrap process" aria-labelledby="steps-title">
  <div class="process-heading"><h2 id="steps-title">How it works</h2>
    <a class="secondary" href="/docs/mcp">Connect your AI assistant <span aria-hidden="true">↗</span></a>
  </div>
  <ol>
    <li>${plan}<div><h3>Start with a floor plan</h3>
      <p>Create a private project. Share a floor plan, a sketch or your measurements with your assistant.</p></div></li>
    <li>${sofa}<div><h3>Try a new layout</h3>
      <p>Ask to move the sofa under the window. Check the space around it in plan, then see the room in 3D.</p></div></li>
    <li>${options}<div><h3>Compare your options</h3>
      <p>Save each design as a separate version. Look at them side by side and keep the one you like.</p></div></li>
  </ol>
</section>`;
}
