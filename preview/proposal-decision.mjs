// The decision stays with the project. Never initialize it from a comment
// or submit its contents as feedback to a contributor.
export function decisionFields(draft = {}) {
  const panel = document.createElement('div');
  panel.className = 'proposal-decision';
  const note = document.createElement('p');
  note.textContent = 'Only project members can see these notes. Include your reasoning so others can revisit the choice later.';
  panel.append(note);
  for (const [name, title, prompt] of [
    ['summary', 'Decision summary', 'What did you decide?'],
    ['rationale', 'Rationale (optional)', 'What trade-offs or constraints should future reviewers know about?'],
  ]) {
    const label = document.createElement('label');
    const input = document.createElement('textarea');
    input.name = name;
    input.dataset.focus = name;
    input.required = name === 'summary';
    input.rows = input.required ? 2 : 3;
    input.maxLength = 2048;
    input.placeholder = prompt;
    input.value = draft[name] ?? '';
    input.addEventListener('input', () => {
      draft[name] = input.value;
      input.setCustomValidity('');
    });
    label.append(title, input);
    panel.append(label);
  }
  return panel;
}

export function readDecision(panel) {
  const summary = panel.querySelector('[name="summary"]');
  const rationale = panel.querySelector('[name="rationale"]');
  summary.setCustomValidity(summary.value.trim() ? '' : 'Summarize this decision before continuing.');
  if (!summary.reportValidity() || !rationale.reportValidity()) return null;
  return {summary: summary.value.trim(), ...(rationale.value.trim() && {rationale:rationale.value.trim()})};
}
