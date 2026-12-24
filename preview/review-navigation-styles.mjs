// Standalone previews include these rules in viewer.css so they also work
// under a same-origin-only style policy. Embedders can supply their own tokens.
export const reviewNavigationStyles = `
  .tk-review-nav, .tk-review-tools, .tk-review-reading, .tk-review-sheets {
    position: absolute;
    color: var(--espresso, #231F1B);
    font: 500 14px/1.4 var(--sans, system-ui, sans-serif);
  }
  .tk-review-nav, .tk-review-tools, .tk-review-reading {
    z-index: 3;
    left: .65rem;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: .25rem;
    max-width: calc(100% - 1.3rem);
  }
  .tk-review-nav { top: .65rem; pointer-events: none; }
  .tk-review-nav :is(button, select) { pointer-events: auto; }
  .tk-review-loading {
    display: inline-flex;
    align-items: center;
    gap: .5rem;
    padding: .5rem .8rem;
    border-radius: 0;
    background: var(--espresso, #231F1B);
    color: var(--parchment, #F3EDE1);
    line-height: 1.25;
    pointer-events: none;
  }
  .tk-review-loading:empty { display: none; }
  .tk-review-loading::before {
    content: "";
    width: .85rem;
    height: .85rem;
    border: 2px solid #F3EDE166;
    border-top-color: currentColor;
    border-right-color: currentColor;
    border-radius: 50%;
  }
  @media (prefers-reduced-motion: no-preference) {
    .tk-review-loading::before { animation: tk-loading-spin .85s linear infinite; }
  }
  @keyframes tk-loading-spin { to { transform: rotate(1turn); } }
  .tk-review-tools { bottom: .65rem; gap: .3rem 0; }
  .tk-review-tools button + button { margin-inline-start: -1px; }
  .tk-review-tools button { position: relative; }
  .tk-review-tools button:is(:hover,:focus-visible,[aria-pressed=true]) { z-index: 1; }
  .tk-review-tools button:focus-visible { z-index: 2; }
  .tk-review-nav > :is(select,button), .tk-review-tools > button { min-height: 2.4rem; }
  .tk-review-nav > select { padding-right: .35rem; }
  .tk-dimensions {
    color: var(--slate, #5C554C);
    font-family: var(--mono, ui-monospace, monospace);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  @media (max-width: 34rem) {
    .tk-dimension-roomy { font-size: 1.4em; }
  }
  @media (max-width: 26rem) {
    .tk-dimension-roomy { font-size: 1.8em; }
  }
  @media (pointer: coarse) {
    .tk-review-nav > :is(select,button), .tk-review-tools > button { min-height: 2.75rem; }
  }
  .tk-review-reading {
    bottom: 3.4rem;
    pointer-events: none;
    background: var(--paper, #FCFAF5);
    padding: .25rem .5rem;
  }
  .tk-review-reading, .tk-review-form :is(input, textarea) {
    font: 400 14px/1.5 var(--mono, ui-monospace, monospace);
    font-variant-numeric: tabular-nums;
  }
  .tk-review-sheets > .tk-review-reading { position: static; min-height: 1.1rem; background: transparent; padding: 0; }
  .tk-review-reading:empty, .tk-review-sheets[hidden], .tk-review-tools:empty { display: none; }
  :is(.tk-review-nav, .tk-review-tools, .tk-review-form) :is(button, select, input, textarea) {
    padding: .42rem .62rem;
    color: inherit;
    background: var(--paper, #FCFAF5);
    border: 1px solid var(--rule, #ABA191);
    border-radius: 0;
    max-width: 100%;
    box-sizing: border-box;
  }
  :is(.tk-review-nav, .tk-review-tools, .tk-review-form) :is(button, select) { font: inherit; }
  .tk-review-form :is(input, textarea) { border-color: var(--field-border, #5C554C); }
  :is(.tk-review-nav, .tk-review-tools, .tk-review-form) :is(button, select):enabled:hover {
    background: var(--wash, #EDE6D9);
    border-color: var(--slate, #5C554C);
    cursor: pointer;
  }
  :is(.tk-review-nav, .tk-review-tools, .tk-review-sheets) :focus-visible {
    outline: 2px solid var(--terracotta, #B34420);
    outline-offset: 2px;
  }
  .tk-review-tools button[aria-pressed=true], .tk-review-tools button[aria-pressed=true]:hover {
    background: var(--terracotta, #B34420);
    border-color: var(--terracotta, #B34420);
    color: var(--parchment, #F3EDE1);
  }
  .tk-review-sheets {
    z-index: 2;
    inset: 0;
    display: flex;
    flex-direction: column;
    padding: 3.5rem .65rem 3.1rem;
    box-sizing: border-box;
    background: var(--parchment, #F3EDE1);
    gap: .5rem;
    overflow: auto;
  }
  .tk-review-plans { display: flex; gap: .7rem; min-height: 6rem; flex: 1; }
  .tk-review-sheet { display: flex; flex-direction: column; min-width: 0; flex: 1; }
  .tk-review-sheet h3 {
    margin: 0; padding: .4rem .6rem;
    border: 1px solid var(--rule, #ABA191); border-bottom: 0;
    font: 400 .8rem/1.4 var(--mono, ui-monospace, monospace);
  }
  .tk-review-sheets svg {
    display: block;
    width: 100%;
    height: 100%;
    min-height: 6rem;
    flex: 1;
    box-sizing: border-box;
    border: 1px solid var(--rule, #ABA191);
    touch-action: none;
    overflow: hidden;
    background: var(--paper, #FCFAF5);
  }
  .tk-review-form { display: flex; align-items: end; gap: .6rem; flex-wrap: wrap; }
  .tk-review-form label { display: grid; gap: .15rem; }
  .tk-review-form input { width: 8em; }
  .tk-review-form textarea { width: 100%; }
  .tk-review-sheets svg [tabindex] { cursor: pointer; }
  main:has(> .tk-review-nav) > .stage-floor-navigation { position: absolute; top: auto; left: auto; right: .65rem; bottom: .65rem; z-index: 3; }
  [data-review-view]:not([data-review-view="3d"]) > .stage-floor-navigation { display: none; }
  .stage-walkthrough-link {
    position: absolute;
    right: .65rem;
    bottom: .65rem;
    z-index: 3;
    padding: .42rem .62rem;
    border: 1px solid var(--rule, #ABA191);
    border-radius: .4rem;
    background: var(--paper, #FCFAF5);
    color: var(--espresso, #231F1B);
    font: 500 14px/1.4 var(--sans, system-ui, sans-serif);
    cursor: pointer;
  }
  .stage-walkthrough-link:enabled:hover { background: var(--wash, #EDE6D9); }
  .stage-walkthrough-link:disabled { opacity: .65; cursor: default; }
  :has(> .tk-review-nav) > .stage-walkthrough-link { bottom: 3.45rem; }
  [data-review-view]:not([data-review-view="3d"]) > .stage-walkthrough-link { display: none; }
  main[data-review-view="3d"]:has(> .stage-floor-navigation:not([hidden])) > .tk-review-tools { max-width: calc(100% - 10.5rem); }
  .tk-review-nav .tk-show-hints { font-size: .85rem; color: var(--slate, #5C554C); }
  .tk-review-sheet h3 .tk-key-hint { margin-left: .65rem; }
  .tk-review-sheet:not(:has([data-room]:focus-visible)) h3 .tk-key-hint,
  .tk-review-sheets:not(:has(g[role=button]:focus-visible)) .tk-review-form > .tk-key-hint { display: none; }
  @media (max-width: 640px) {
    .tk-review-plans { flex-direction: column; }
    .tk-review-sheets { padding-block: 5.75rem; }
    .tk-review-reading { bottom: 5.75rem; }
    .tk-review-nav select { max-width: 44vw; }
  }
`;
