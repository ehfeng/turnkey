// Keep both canvases at the same dimensions while switching. display:none
// would collapse a hidden WebGL stage and force it to refit on the next flip.
export const comparisonSwitchStyle = `
.tk-comparison-modes {
  display: flex; align-items: center; flex-wrap: wrap;
  gap: .75rem; margin-block: .9rem;
}
.tk-comparison-modes > [hidden] { display: none !important; }
.tk-comparison-modes .tk-comparison-switch {
  min-width: 0; max-width: 100%;
  display: grid; grid-template-columns: repeat(2,minmax(0,1fr));
  padding: .2rem; gap: .2rem;
}
.tk-comparison-switch > span:not(.tk-key-hint) {
  display: block; padding: .4rem .7rem;
  overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  border-radius: .2rem; text-align: center;
}
.tk-comparison-switch > [data-active] {
  background: var(--terracotta, #B34420); color: var(--paper, #FCFAF5); font-weight: 600;
}
dialog #comparison-cards[data-flip] { grid-template-columns: minmax(0,1fr); }
#comparison-cards[data-flip] .comparison-card { grid-area: 1 / 1; }
#comparison-cards[data-flip] .comparison-card[inert] { visibility: hidden; pointer-events: none; }
#comparison-cards[data-flip] .comparison-view {
  aspect-ratio: auto; height: clamp(12rem, 48vh, 35rem); height: clamp(12rem, 48dvh, 35rem);
}
@media (max-width: 42rem) {
  .tk-comparison-modes { gap: .6rem; }
  .tk-comparison-modes .tk-comparison-switch { flex-basis: 100%; order: 1; }
  .tk-comparison-modes button { min-height: 2.75rem; }
}
`;

export const reviewVersionsStyle = `
.tk-review-versions {
  --review-divider: var(--linen, #D6CCBC);
  --review-accent: var(--terracotta, #B34420);
  --review-muted: var(--slate, #5C554C);
  --review-space: clamp(.9rem, 2.4vw, 1.5rem);
  box-sizing: border-box;
  width: min(75rem, calc(100% - 2rem));
  max-width: none;
  max-height: calc(100vh - 2rem);
  max-height: calc(100dvh - 2rem);
  overflow: auto;
  overscroll-behavior: contain;
  scroll-padding-block-start: 5rem;
  padding: 0;
  border: 1px solid var(--review-divider);
  border-radius: .85rem;
  box-shadow: 0 1rem 3rem #231F1B26;
  color: var(--espresso, #231F1B);
  background: var(--parchment, #F3EDE1);
  font: 14px/1.5 var(--sans, system-ui, sans-serif);
}
.tk-review-versions::backdrop { background: rgb(35 31 27 / 56%); }
.tk-review-versions-header {
  position: sticky;
  z-index: 1;
  inset-block-start: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .75rem;
  padding: .75rem var(--review-space);
  border-bottom: 1px solid var(--review-divider);
  background: var(--paper, #FCFAF5);
}
.tk-review-versions-header h2 {
  margin: 0;
  font-size: clamp(1.125rem, 2vw, 1.5rem);
  line-height: 1.2;
  font-family: var(--display, var(--sans, system-ui, sans-serif));
  font-weight: 700;
}
.tk-review-versions-content { padding: var(--review-space); }
.tk-review-versions-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: .65rem 1.25rem;
  margin-block-end: 1rem;
}
.tk-review-versions-controls p { margin: 0; padding-block-end: .5rem; color: var(--review-muted); }
.tk-review-versions label { display: grid; gap: .3rem; min-width: 0; font-weight: 500; }
.tk-review-versions-controls label { width: min(100%, 15rem); }
.tk-review-versions :is(button, select) {
  box-sizing: border-box;
  min-height: 2.5rem;
  max-width: 100%;
  padding: .4rem .65rem;
  border: 1px solid var(--review-divider);
  border-radius: .4rem;
  color: inherit;
  background: var(--paper, #FCFAF5);
  font: inherit;
}
.tk-review-versions button { cursor: pointer; font-weight: 500; }
  .tk-review-versions select { border-color: var(--field-border, var(--review-muted)); }
.tk-review-versions button:hover { background: var(--wash, #EDE6D9); border-color: var(--review-muted); }
.tk-review-versions :focus-visible { outline: 2px solid var(--review-accent); outline-offset: 2px; }
.tk-review-versions #comparison-status { margin: 0 0 .75rem; }
.tk-review-versions #comparison-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
.tk-review-versions .comparison-card {
  min-width: 0;
  margin: 0;
  padding: .85rem;
  border: 1px solid var(--review-divider);
  border-radius: .65rem;
  background: var(--paper, #FCFAF5);
  overflow-wrap: anywhere;
}
.tk-review-versions .comparison-card select { width: 100%; min-width: 0; }
.tk-review-versions .comparison-view {
  position: relative;
  height: clamp(12rem, 47vh, 31rem);
  height: clamp(12rem, 47dvh, 31rem);
  margin-block-start: .75rem;
  overflow: hidden;
  border-radius: .4rem;
  background: var(--wash, #EDE6D9);
}
.tk-review-versions .comparison-view :is(iframe, canvas) { display: block; width: 100%; height: 100%; border: 0; }
.tk-review-versions .comparison-card p { margin: .75rem 0; color: var(--review-muted); }
.tk-review-versions :is(#comparison-status, .comparison-card > p, .comparison-card > .actions):empty { display: none; }
.tk-review-versions .comparison-card > a {
  display: inline-flex;
  flex-wrap: wrap;
  gap: .25em;
  align-items: center;
  min-height: 2.5rem;
  margin-block-start: .35rem;
  color: var(--review-accent);
  font-weight: 500;
  text-underline-offset: .16em;
}
@media (max-width: 42rem) {
  .tk-review-versions {
    width: calc(100% - 1rem);
    max-height: calc(100vh - 1rem);
    max-height: calc(100dvh - 1rem);
  }
  .tk-review-versions #comparison-cards { grid-template-columns: minmax(0, 1fr); }
  .tk-review-versions .comparison-view { height: clamp(12rem, 38vh, 22rem); height: clamp(12rem, 38dvh, 22rem); }
  .tk-review-versions-controls { display: grid; gap: .55rem; }
  .tk-review-versions-controls p { padding: 0; }
}
@media (pointer: coarse) {
  .tk-review-versions :is(button, select, .comparison-card > a) { min-height: 2.75rem; }
}
`;
