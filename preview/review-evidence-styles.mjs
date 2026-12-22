export const reviewEvidenceStyles = `
  .tk-review-evidence, .tk-review-photo-dialog {
    --evidence-ink: var(--espresso, #231F1B);
    --evidence-muted: var(--slate, #5C554C);
    --evidence-line: var(--linen, #D6CCBC);
    --evidence-accent: var(--terracotta, #B34420);
    --evidence-tint: var(--wash, #EDE6D9);
    --evidence-paper: var(--paper, #FCFAF5);
    box-sizing: border-box;
    color: var(--evidence-ink);
    font: 14px/1.5 var(--sans, system-ui, sans-serif);
  }
  .tk-review-evidence *, .tk-review-photo-dialog * { box-sizing: border-box; }
  .tk-review-evidence [hidden], .tk-review-photo-dialog [hidden] { display: none; }
  .tk-review-evidence {
    position: absolute;
    z-index: 5;
    inset: var(--evidence-top, .65rem) var(--house-gutter, .65rem) 3.5rem auto;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    width: min(24rem, calc(100% - 2 * var(--house-gutter, .65rem)));
    pointer-events: none;
  }
  .tk-review-evidence > summary, .tk-review-evidence-panel { pointer-events: auto; }
  .tk-review-evidence > summary {
    display: flex;
    align-items: center;
    gap: .65rem;
    min-height: 2.75rem;
    padding: .55rem .75rem;
    border: 1px solid var(--evidence-line);
    border-radius: .55rem;
    background: var(--evidence-paper);
    font-weight: 500;
    cursor: pointer;
    list-style: none;
  }
  .tk-review-evidence summary::-webkit-details-marker { display: none; }
  .tk-review-evidence:not([open]) > summary .tk-key-hint { display: none; }
  .tk-review-evidence summary::after {
    content: '';
    inline-size: .45rem;
    block-size: .45rem;
    margin-block-start: -.2rem;
    border: solid currentColor;
    border-width: 0 1.5px 1.5px 0;
    transform: rotate(45deg);
  }
  .tk-review-evidence[open] > summary::after { transform: rotate(225deg); margin-block-start: .2rem; }
  .tk-review-evidence summary:hover { background: var(--evidence-tint); }
  .tk-review-evidence[open] > summary { color: var(--evidence-accent); border-color: currentColor; background: var(--evidence-paper); }
  .tk-review-evidence:not([open]) > .tk-review-evidence-panel { display: none; }
  .tk-review-evidence-panel {
    position: absolute;
    inset: 3.2rem 0 auto;
    max-height: calc(100% - 3.2rem);
    overflow: auto;
    overscroll-behavior: contain;
    background: var(--evidence-paper);
    border: 1px solid var(--evidence-line);
    border-radius: .75rem;
    box-shadow: 0 6px 20px #231F1B1A;
    scrollbar-width: thin;
  }
  .tk-review-evidence :is(button, select), .tk-review-photo-dialog button {
    min-height: 2.75rem;
    padding: .5rem .7rem;
    border: 1px solid var(--evidence-line);
    border-radius: .45rem;
    color: inherit;
    background: var(--evidence-paper);
    font: inherit;
  }
  .tk-review-evidence button, .tk-review-photo-dialog button { cursor: pointer; font-weight: 500; }
  .tk-review-evidence button[aria-disabled=true] { cursor: progress; opacity: .72; }
  .tk-review-evidence :is(button, select):hover, .tk-review-photo-dialog button:hover { background: var(--evidence-tint); }
  .tk-review-evidence :focus-visible, .tk-review-photo-dialog :focus-visible { outline: 2px solid var(--evidence-accent); outline-offset: 2px; }
  .tk-review-evidence .tk-evidence-primary { width: 100%; color: var(--parchment, #F3EDE1); background: var(--evidence-accent); border-color: transparent; }
  .tk-review-evidence .tk-evidence-primary:hover { background: var(--evidence-ink); }
  .tk-review-evidence label { display: grid; min-width: 0; gap: .3rem; font-weight: 500; }
  .tk-review-evidence select { width: 100%; min-width: 0; font-weight: 400; border-color: var(--field-border, var(--evidence-muted)); }
  .tk-evidence-comparison, .tk-evidence-section, .tk-evidence-reference { display: grid; gap: .75rem; padding: .75rem 1rem; }
  .tk-evidence-feedback { display: grid; align-items: start; gap: .45rem; }
  .tk-evidence-feedback button { justify-self: start; }
  .tk-review-evidence :is(small, output), .tk-review-photo-dialog small { color: var(--evidence-muted); font-size: .8125rem; overflow-wrap: anywhere; }
  .tk-review-evidence output { display: block; }
  .tk-review-evidence output:empty { display: none; }
  .tk-evidence-sections {
    display: flex;
    gap: .25rem;
    margin: .65rem .75rem;
    padding: .25rem;
    border-radius: .55rem;
    background: var(--evidence-tint);
  }
  .tk-evidence-sections button { flex: 1; border-color: transparent; padding-inline: .35rem; background: transparent; }
  .tk-evidence-sections button:nth-child(2) { flex: 1.95; }
  .tk-evidence-sections button:hover { background: var(--evidence-line); }
  .tk-evidence-sections button[aria-pressed=true] { color: var(--evidence-accent); border-color: currentColor; background: var(--evidence-paper); }
  .tk-evidence-reference { background: var(--parchment, #F3EDE1); }
  .tk-evidence-reference:has(output:empty) { grid-template-columns: minmax(0, 1fr) auto; align-items: center; }
  .tk-evidence-comparison, .tk-evidence-section, .tk-evidence-reference { border-top: 1px solid var(--evidence-line); }
  .tk-evidence-filters { display: flex; gap: .55rem; }
  .tk-evidence-filters > label { flex: 1; }
  .tk-evidence-filters > label + label { flex: 1.45; }
  .tk-evidence-media-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
  .tk-evidence-media-actions:empty { display: none; }
  .tk-evidence-figure, .tk-review-photo-dialog figure { display: grid; gap: .55rem; margin: 0; }
  .tk-evidence-image-frame {
    display: grid;
    place-items: center;
    min-height: 5rem;
    overflow: hidden;
    border-radius: .45rem;
    background: var(--evidence-tint);
  }
  .tk-evidence-image-frame img, .tk-review-photo-dialog img { display: block; width: 100%; object-fit: contain; }
  .tk-evidence-image-frame img { aspect-ratio: 16 / 10; max-height: 35vh; }
  .tk-evidence-figure figcaption, .tk-review-photo-dialog figcaption { display: grid; gap: .2rem; overflow-wrap: anywhere; }
  .tk-evidence-figure figcaption p, .tk-review-photo-dialog figcaption p, .tk-evidence-section p { margin: 0; }
  .tk-evidence-figure figcaption strong { font-size: .9375rem; }
  .tk-evidence-section > button { justify-self: start; }
  .tk-evidence-panorama { display: grid; gap: .6rem; }
  .tk-panorama-view { position: relative; }
  .tk-panorama-view canvas { display: block; width: 100%; height: auto; aspect-ratio: 16 / 10; touch-action: none; border-radius: .45rem; }
  .tk-panorama-view > .tk-key-hint {
    position: absolute; bottom: .65rem; left: 50%; transform: translateX(-50%);
    padding: .3rem .5rem; border-radius: .35rem; background: var(--evidence-paper);
  }
  .tk-evidence-empty { color: var(--evidence-muted); }
  .tk-evidence-figure { grid-template-columns: minmax(0, 1fr) auto; }
  .tk-evidence-image-frame { grid-column: 1 / -1; }
  .tk-evidence-figure > button { grid-area: 2 / 2; align-self: start; }
  .tk-evidence-figure > figcaption { grid-area: 2 / 1; }
  .tk-evidence-history { margin: 0; padding: 0; list-style: none; }
  .tk-evidence-history li { display: grid; gap: .15rem; padding: .55rem 0; border-top: 1px solid var(--evidence-line); overflow-wrap: anywhere; }
  .tk-evidence-history a { color: var(--evidence-accent); font-weight: 500; text-underline-offset: .16em; }
  .tk-evidence-reference small, .tk-evidence-section > small, .tk-evidence-history small { font: 400 .8125rem/1.5 var(--mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; }
  .tk-review-photo-dialog {
    width: min(68rem, calc(100% - 1.5rem));
    max-height: min(90vh, 90dvh);
    padding: clamp(.75rem, 2vw, 1.25rem);
    border: 1px solid var(--evidence-line);
    border-radius: .75rem;
    background: var(--evidence-paper);
    overflow: auto;
    overscroll-behavior: contain;
  }
  .tk-review-photo-dialog::backdrop { background: #231F1BB8; }
  .tk-review-photo-dialog header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: .75rem; }
  .tk-review-photo-dialog h2 { margin: 0; font: 700 1.125rem/1.25 var(--display, var(--sans, system-ui, sans-serif)); overflow-wrap: anywhere; }
  .tk-review-photo-dialog img { max-height: 66vh; max-height: 66dvh; border-radius: .45rem; background: var(--evidence-tint); }
  [data-review-reference-sheet] > :not(.tk-reference-image) { visibility: hidden; }
  .tk-reference-image { pointer-events: none; }
  [data-review-reference] .tk-review-tools button[aria-pressed], [data-review-reference] .tk-review-form { display: none; }
`;
