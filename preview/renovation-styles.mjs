export const renovationStyles = `
.renovation {
  --gap:clamp(.85rem,2.4vw,2rem);
  width:min(78rem,96vw); max-width:none; max-height:94dvh; margin:auto;
  padding:0; border:1px solid var(--espresso); border-radius:.65rem;
  background:var(--paper); color:var(--espresso); font:400 1rem/1.4 var(--sans);
  box-shadow:0 1rem 4rem #231f1b2e; overscroll-behavior:contain;
}
.renovation::backdrop {background:#231f1b77}
.renovation h2,.renovation h3 {margin:0; font:700 1.8rem/1.1 var(--display)}
.renovation h3 {font-size:1.4rem}
.renovation .rn-top,.renovation .rn-tools,.rn-filters,.rn-legend {
  display:flex; align-items:center; gap:.55rem; flex-wrap:wrap;
}
.renovation .rn-top {padding:1rem var(--gap); justify-content:space-between; border-bottom:1px solid var(--rule); background:var(--parchment)}
.renovation :is(button,input,textarea,select) {
  font:inherit; padding:.45rem .75rem; border:1px solid var(--field-border); border-radius:.3rem;
  min-width:0; max-width:100%; background:var(--paper); color:inherit;
}
.renovation :is(button,select) {cursor:pointer; font-size:.94rem; font-weight:500}
.renovation button:enabled:hover {background:var(--wash)}
.renovation button.rn-primary {background:var(--espresso); border-color:var(--espresso); color:var(--paper)}
.renovation button.rn-primary:enabled:hover {background:var(--terracotta)}
.renovation input[type=checkbox] {flex:none; min-height:0; height:1.12rem; width:1.12rem; margin:.25rem 0 0; cursor:pointer}
.renovation :disabled {cursor:default}
.rn-content,.rn-calendar {padding:1.15rem var(--gap)}
.rn-content>.rn-tools {justify-content:flex-end}
.rn-scope {margin-right:auto; color:var(--slate); font-size:.94rem}
.rn-form .rn-blocked {overflow-wrap:anywhere}
.rn-message:not(:empty) {color:var(--terracotta); margin:1rem var(--gap) 0; overflow-wrap:anywhere}
.renovation.rn-impact {width:min(42rem,96vw)}
.rn-update {display:flex; align-items:center; flex-wrap:wrap; justify-content:space-between; gap:.6rem; margin-bottom:1rem;
  border-left:3px solid #326967; padding:.65rem .9rem; background:var(--parchment); overflow-wrap:anywhere}
.rn-form .rn-muted {overflow-wrap:anywhere; font-size:.9rem}
.rn-summary {display:grid; grid-template-columns:1.6fr repeat(3,1fr); margin:1rem 0 1.25rem; padding:1rem 0; border-block:1px solid var(--rule)}
.rn-summary>div+div {padding-left:var(--gap); border-left:1px solid var(--linen)}
.rn-summary strong {display:block; font:700 clamp(1.45rem,2.25vw,2rem)/1.2 var(--display)}
.rn-summary .rn-muted {font-size:.875rem; margin-top:.2rem}
.rn-summary>div {min-width:0; overflow-wrap:anywhere}
.rn-views {display:inline-flex}
.renovation .rn-views button {border-radius:.3rem 0 0 .3rem}
.renovation .rn-views button+button {border-radius:0 .3rem .3rem 0; margin-left:-1px}
.renovation .rn-views button[aria-pressed=true] {background:var(--espresso); color:var(--paper); border-color:var(--espresso)}
.renovation .rn-views button:focus-visible {z-index:1}
.rn-ranges {margin-top:1rem}
.rn-legend[hidden] {display:none}
.rn-label {text-transform:uppercase; color:var(--slate); font:.72rem/1.35 var(--mono); letter-spacing:.055em}
.rn-legend {margin-left:auto; gap:.9rem; font-size:.86rem}
.rn-legend span {display:flex; align-items:center; gap:.4rem}
.rn-legend span::before {content:""; width:.88rem; height:.62rem; border-radius:2px; background:var(--bar)}
.rn-permit {--bar:#786789}
.rn-work {--bar:#326967}
.rn-material {--bar:#a45828}
.rn-legend .rn-critical::before,.rn-bar.rn-critical {outline:1.5px solid var(--espresso); outline-offset:2px}
.rn-legend .rn-critical::before {width:.7rem; height:.37rem}
.rn-table {margin-top:1.15rem; border-bottom:1px solid var(--rule)}
.rn-row,.rn-axis {display:grid; grid-template-columns:29% 19% minmax(0,1fr); font-size:.89rem; align-items:center}
.rn-axis {background:var(--parchment); border-block:1px solid var(--rule); padding:.55rem 0; position:sticky; top:0; z-index:1}
.rn-axis>.rn-label:first-child {padding-left:.5rem}
.rn-row+.rn-row {border-top:1px solid var(--linen)}
.rn-dates {padding:.6rem .5rem .6rem 0}
.rn-task {display:flex; gap:.7rem; padding:1rem .7rem 1rem .4rem; overflow-wrap:anywhere}
.rn-task>div {min-width:0}
.renovation button.rn-name {display:block; text-align:left; font-size:1rem; font-weight:600; background:none; border:0; min-height:0; padding:0; overflow-wrap:anywhere}
.renovation button.rn-name:hover {background:none; text-decoration:underline}
.rn-muted,.rn-done .rn-name,.rn-foot {color:var(--slate)}
.rn-done .rn-name {text-decoration:line-through}
.rn-done .rn-bar {opacity:.5}
.rn-blocked {color:#864218}
.rn-ready {color:#28615a}
.rn-risk,.renovation .rn-delete {color:var(--terracotta); font-weight:600}
.rn-track {position:relative; margin-right:.6rem; min-width:0}
.rn-axis .rn-track {height:1.2rem}
.rn-axis .rn-track span {position:absolute; font:.77rem/1.5 var(--mono); white-space:nowrap}
.rn-row .rn-track {
  align-self:stretch; background:repeating-linear-gradient(to right,var(--linen) 0 1px,transparent 1px var(--step));
  border-right:1px solid var(--linen);
}
.rn-bar,.rn-today,.rn-due {position:absolute; display:block}
.rn-bar {top:50%; transform:translateY(-50%); min-width:3px; height:1.5rem; line-height:1.5rem; border-radius:3px;
  background:var(--bar); color:white; font-size:.83rem; font-weight:600; text-align:center; cursor:pointer;
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap}
.rn-today {inset-block:0; border-left:1px dashed var(--terracotta)}
.rn-project-due {position:absolute; inset-block:0; border-left:2px dashed var(--terracotta); z-index:1; pointer-events:none}
.rn-due {top:50%; height:2.3rem; transform:translateY(-50%); border-left:2px solid var(--terracotta); box-shadow:1px 0 var(--paper)}
.rn-foot {font-size:.875rem; margin:1rem 0 0}
.rn-empty {max-width:33rem; margin:2rem auto 4rem; text-align:center}
.renovation.rn-detail {width:min(36rem,96vw)}
.renovation .rn-form {margin:0; padding:1.25rem var(--gap); display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.9rem}
.rn-form label,.rn-form legend {display:grid; gap:.3rem; font-size:.94rem; font-weight:500; min-width:0}
.rn-form label :is(input,select,textarea) {width:100%; font-weight:400}
.rn-wide {grid-column:1/-1; min-width:0}
.rn-form fieldset {border:1px solid var(--rule); padding:.5rem .8rem}
.rn-timing summary {cursor:pointer; font-size:.94rem; font-weight:500}
.rn-timing-fields {display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.9rem; margin:.55rem 0}
.rn-deps {max-height:9rem; overflow:auto}
.rn-deps label {display:flex; gap:.65rem; font-weight:400; padding:.2rem 0; overflow-wrap:anywhere}
.rn-form output {background:var(--parchment); padding:.65rem; overflow-wrap:anywhere}
.rn-project-estimate {margin-top:.4rem; font-weight:500}
.rn-form :is(output,.rn-message):empty {display:none}
.rn-form .rn-message {margin:0}
.rn-form .rn-tools {justify-content:space-between}
.rn-form .rn-primary {margin-left:auto}
.rn-subscription input {width:100%; margin-bottom:1rem}
.rn-subscription button+button {margin-left:.5rem}
.rn-calendar h3 {margin-top:1.6rem}
.rn-calendar>p:first-child {margin-top:0}
@media (min-width:780px) {
  .rn-content>.rn-tools {margin-top:-.15rem}
}
@media (max-width:1050px) {
  .rn-legend {margin-left:0; width:100%}
}
@media (max-width:850px) {
  .rn-axis .rn-track span:nth-child(even) {display:none}
}
@media (max-width:680px) {
  .renovation .rn-top {padding-block:.65rem}
  .rn-scope {width:100%; font-size:.86rem}
  .rn-content>.rn-tools {gap:.35rem}
  .rn-content>.rn-tools button {flex:auto; font-size:.86rem; padding-inline:.3rem}
  .rn-content {padding-block:.75rem}
  .rn-summary {margin:.75rem 0; padding:.65rem 0; grid-template-columns:1.7fr 1fr}
  .rn-summary>div:first-child {grid-row:span 3; padding-right:.4rem}
  .rn-summary>div+div {display:flex; align-items:center; justify-content:space-between; gap:.2rem; padding-left:.6rem}
  .rn-summary>div+div strong {font-size:1.18rem}
  .rn-filters select {flex:1; width:30%}
  .rn-views {width:100%}
  .rn-views button {flex:1}
  .rn-table {margin-top:.7rem}
  .rn-row,.rn-axis {grid-template-columns:56% 44%}
  .rn-axis>.rn-label {display:none}
  .rn-track {grid-column:1/-1}
  .rn-row .rn-track {height:2.75rem}
  .rn-task,.rn-dates {padding:.65rem .35rem .3rem 0}
  .rn-task {gap:.45rem}
  .rn-dates {text-align:right}
  .rn-legend {gap:.65rem; font-size:.8rem}
  .renovation :is(button,select,input) {padding:.45rem}
  .renovation h2 {font-size:1.5rem}
  .rn-form label {font-size:.87rem}
}
@media (max-width:350px) {
  .rn-content>.rn-tools button {flex-basis:45%}
  .rn-summary {grid-template-columns:1.45fr 1fr}
}
`;
