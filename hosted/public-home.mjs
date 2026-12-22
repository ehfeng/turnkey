// Small inline drawings keep the steps visible before the interactive scene loads.
function drawing(content) {
  return `<svg viewBox="0 0 100 68" width="100" height="68" aria-hidden="true"
    fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">${content}</svg>`;
}

const plan = drawing(`<path fill="var(--wash)" d="M12 10h68v42H12z"/>
  <path d="M44 10v14m0 12v16m0-24h36M31 10v5h-9v-5M50 52V42a10 10 0 0 1 10 10M12 5h68M12 3v4m68-4v4M6 10v42M4 10h4M4 52h4"/>
  <path fill="var(--paper)" d="m62 55 24-25 5 5-24 25-9 3z"/><path d="m62 55 5 5m15-26 5 5"/>`);
const sofa = drawing(`<path fill="var(--wash)" d="M17 36V22a6 6 0 0 1 6-6h48a6 6 0 0 1 6 6v14l-6 14H22Z"/>
  <path d="M47 17v20M24 42v-3a4 4 0 0 1 4-4h38a4 4 0 0 1 4 4v3"/>
  <path fill="var(--paper)" d="M12 33a6 6 0 0 1 12 0v9h46v-9a6 6 0 0 1 12 0v15a4 4 0 0 1-4 4H16a4 4 0 0 1-4-4Z"/>
  <path d="M18 52v5m58-5v5M5 59h84M62 8h30m-4-4 4 4-4 4M66 4l-4 4 4 4"/>`);
const options = drawing(`<path fill="var(--wash)" d="M7 12h51v37H7z"/><path d="M15 20h25v9H15zM15 36h7v6h-7z"/>
  <path fill="var(--paper)" d="M34 22h51v36H34z"/><path d="M42 30h9v20h-9zM58 35h7v10h-7zM72 30h6v7h-6z"/>
  <circle cx="83" cy="51" r="11" fill="var(--terracotta)"/><path stroke="var(--parchment)" d="m78 51 3.5 3.5 6-7"/>`);

function demo() {
  return `<figure id="demo" aria-label="Interactive living room demo">
  <figcaption>
    <span>Living room <small>5.4 × 4.2 m</small></span>
    <div class="switch" role="group" aria-label="View" hidden>
      <button type="button" data-view="3d" aria-pressed="true">3D</button>
      <button type="button" data-view="plan" aria-pressed="false">Plan</button>
    </div>
  </figcaption>
  <div class="scene">
    <img width="1200" height="900" src="/app/living-room.jpg" fetchpriority="high"
      alt="Sample 3D living room with a sofa below framed art and a chair beside the window">
    <canvas tabindex="0" aria-label="3D living room. Drag or use arrow keys to rotate." hidden></canvas>
  </div>
  <div class="demo-tools" hidden>
    <div class="switch" role="group" aria-label="Furniture layout">
      <button type="button" data-layout="0" aria-pressed="true">Layout A</button>
      <button type="button" data-layout="1" aria-pressed="false">Layout B</button>
    </div>
    <span class="drag-hint">Drag to rotate</span>
    <button type="button" class="reset" aria-label="Reset view" title="Reset view">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 10a8 8 0 1 1 1.6 7M4 4v6h6"/>
      </svg>
    </button>
  </div>
  <span class="sr-only" role="status">Sofa below the art, chair by the window.</span>
</figure>`;
}

export function homeContent(login) {
  return `<section class="hero wrap" aria-labelledby="home-title">
  <div class="intro">
    <h1 id="home-title">See what fits<br>in your home.</h1>
    <p>Share a floor plan or measurements with ChatGPT or Claude. Compare layouts in 3D and check clearances before you buy furniture or start a renovation.</p>
    <div class="actions">
      <a class="primary" id="google-login" rel="nofollow" href="${login}">Continue with Google <span aria-hidden="true">→</span></a>
      <a class="secondary" href="#demo">Try the demo <span aria-hidden="true">↘</span></a>
    </div>
  </div>
  ${demo()}
</section>
<section id="how-it-works" class="wrap process" aria-labelledby="steps-title">
  <h2 id="steps-title">How it works</h2>
  <ol>
    <li>${plan}<h3>Start with a floor plan</h3>
      <p>Create a private project. Connect your assistant and share a floor plan, a sketch or the measurements you have.</p></li>
    <li>${sofa}<h3>Try a new layout</h3>
      <p>Ask your assistant to move the sofa under the window. Check the space around it in the floor plan, then see the room in 3D.</p></li>
    <li>${options}<h3>Compare your options</h3>
      <p>Save each design as a separate version. Put them side by side, see what changed and keep the one you like.</p></li>
  </ol>
  <a class="secondary" href="/docs/mcp">Connect your AI assistant <span aria-hidden="true">→</span></a>
</section>`;
}
