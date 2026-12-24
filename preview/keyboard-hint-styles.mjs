// The standalone source preview serves these rules in viewer.css under its
// same-origin style policy. Embedders and the other viewers install them once.
export const keyboardHintStyles = `
  .tk-key-hint {
    display: inline-flex;
    align-items: center;
    gap: .22rem;
    white-space: nowrap;
    vertical-align: middle;
    font: 500 12px/1.35 var(--sans, system-ui, sans-serif);
    color: inherit;
    pointer-events: none;
  }
  .tk-key-hint kbd {
    box-sizing: border-box;
    display: inline-grid;
    place-items: center;
    min-width: 1.55em;
    padding: 0 .3em;
    border: 1px solid var(--linen, #D6CCBC);
    border-radius: .28rem;
    box-shadow: 0 1px 0 var(--linen, #D6CCBC);
    color: var(--espresso, #231F1B);
    background: var(--parchment, #F3EDE1);
    font: 500 12px/1.35 var(--mono, ui-monospace, monospace);
  }
  :where(.tk-key-owner) { position: relative; }
  .tk-key-owner > .tk-key-hint {
    position: absolute; z-index: 1; right: .25rem; top: 0; transform: translateY(-55%);
  }
  .tk-key-hint > span { margin-inline-start: .16rem; }
  :root:not([data-tk-keyboard]) :is(.tk-key-hint,.tk-hint-group,.tk-show-hints),
  :root:has(dialog:modal) :is(.tk-key-hint,.tk-hint-group):not(dialog:modal *),
  :root:not([data-tk-learned]) .tk-show-hints,
  .tk-key-owner:disabled > .tk-key-hint,
  .tk-key-hint:is([hidden],[data-learned]:not([data-fading])),
  .tk-hint-group:not(:has(.tk-key-hint:not([hidden],[data-learned]))) { display: none !important; }
  .tk-key-hint[data-fading][data-learned] { visibility: hidden; }
  .tk-shortcut-tip, .tk-key-ghost {
    position: fixed; pointer-events: none; z-index: 2147483647;
  }
  .tk-shortcut-tip {
    max-width: min(24rem, calc(100vw - 1rem)); padding: .38rem .62rem; border-radius: .45rem;
    font: 500 13px/1.5 var(--sans, system-ui, sans-serif);
    background: var(--espresso, #231F1B); color: var(--parchment, #F3EDE1);
    box-sizing: border-box; text-align: center; white-space: pre-line;
  }
  .tk-key-ghost { transform-origin: center; }
  .tk-key-ghost::after {
    content: ''; width: 3px; height: 3px; border-radius: 50%; position: absolute; left: 50%; top: 50%;
    color: var(--terracotta, #B34420); box-shadow: -19px -6px, -10px -15px, 3px -19px, 16px -12px, 21px 0;
    animation: tk-key-dust .35s ease-out both;
  }
  @keyframes tk-key-dust {
    0%, 30% { opacity: 0; transform: scale(.25); }
    65% { opacity: .85; }
    100% { opacity: 0; transform: scale(1.4); }
  }
  .tk-orbit-hint {
    position: absolute;
    z-index: 3;
    bottom: 4.1rem;
    left: .65rem;
    padding: .35rem .5rem;
    border-radius: .4rem;
    background: var(--paper, #fff);
    color: var(--espresso, #231F1B);
  }
  canvas:not(:focus-visible) + .tk-orbit-hint,
  :is([data-review-walking], [data-review-picking], [data-review-view]:not([data-review-view="3d"])) > .tk-orbit-hint { display: none; }
  .tk-walk-keys {
    display: flex;
    gap: .4rem 1rem;
    flex-wrap: wrap;
    justify-content: center;
    width: max-content;
    max-width: calc(100% - 1.5rem);
    box-sizing: border-box;
    position: absolute;
    z-index: 3;
    left: 50%;
    bottom: 4.7rem;
    transform: translateX(-50%);
    padding: .45rem .7rem;
    background: var(--espresso, #231F1B);
    color: var(--parchment, #F3EDE1);
    border-radius: .5rem;
    pointer-events: none;
  }
  :root:not([data-tk-keyboard]) .tk-walk-keys, .tk-walk-keys[hidden] { display: none; }
  @media (max-width: 520px) {
    [data-review-walking] > .tk-walk-keys { bottom: 6.5rem; column-gap: .6rem; }
  }
  @media (max-width: 370px) {
    .tk-walk-keys { max-width: min(14rem, 100% - 1.5rem); }
  }
`;
