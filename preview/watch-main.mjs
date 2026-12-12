// A pinned view stays on its revision. Only the shortcut follows changes to main.
export function watchMain(projectId, onHead) {
  let pending = false;
  async function check() {
    if (document.hidden || pending) return;
    pending = true;
    let result;
    try {
      const response = await fetch('/api/projects/' + encodeURIComponent(projectId) + '/branches');
      if (response.ok) result = await response.json();
    } catch {
      // Keep the last known state while offline.
    } finally {
      pending = false;
    }
    if (result?.branches) onHead(result.branches.find(row => row.name === 'main')?.headRevisionId);
  }
  document.addEventListener('visibilitychange', check);
  window.addEventListener('pageshow', event => { if (event.persisted) void check(); });
  setInterval(check, 60000);
}
