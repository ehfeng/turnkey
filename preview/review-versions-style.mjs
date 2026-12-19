export const reviewVersionsStyle = `
.tk-review-versions {
  --review-divider: #d4ded5;
  --review-accent: #254e3d;
  --review-muted: #4a6156;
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
  box-shadow: 0 1.5rem 4rem #19372e30;
  color: #19372e;
  background: #f7f9f6;
  font: 14px/1.45 system-ui, sans-serif;
}
.tk-review-versions::backdrop { background: rgb(18 40 31 / 56%); }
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
  background: white;
}
.tk-review-versions-header h2 {
  margin: 0;
  font-size: clamp(1.125rem, 2vw, 1.5rem);
  line-height: 1.2;
  font-weight: 650;
  letter-spacing: -.02em;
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
.tk-review-versions label { display: grid; gap: .3rem; min-width: 0; font-weight: 600; }
.tk-review-versions-controls label { width: min(100%, 15rem); }
.tk-review-versions :is(button, select) {
  box-sizing: border-box;
  min-height: 2.5rem;
  max-width: 100%;
  padding: .4rem .65rem;
  border: 1px solid #a7b8ac;
  border-radius: .4rem;
  color: inherit;
  background: white;
  font: inherit;
}
.tk-review-versions button { cursor: pointer; font-weight: 600; }
.tk-review-versions button:hover { background: #eaf0e9; border-color: #819b89; }
.tk-review-versions :focus-visible { outline: 2px solid #246649; outline-offset: 2px; }
.tk-review-versions #comparison-status { margin: 0 0 .75rem; }
.tk-review-versions #comparison-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
.tk-review-versions .comparison-card {
  min-width: 0;
  margin: 0;
  padding: .85rem;
  border: 1px solid var(--review-divider);
  border-radius: .65rem;
  background: white;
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
  background: #e8ede7;
}
.tk-review-versions .comparison-view :is(iframe, canvas) { display: block; width: 100%; height: 100%; border: 0; }
.tk-review-versions .comparison-card p { margin: .75rem 0; color: var(--review-muted); }
.tk-review-versions :is(#comparison-status, .comparison-card > p, .comparison-card > .actions):empty { display: none; }
.tk-review-versions .comparison-card > a {
  display: inline-flex;
  align-items: center;
  min-height: 2.5rem;
  margin-block-start: .35rem;
  color: var(--review-accent);
  font-weight: 600;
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
