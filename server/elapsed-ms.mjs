// Dependency-free so the compute worker doesn't bundle the app's MCP catalog.
export function elapsedMs(started) {
  return Math.min(3_600_000, Math.max(0, Math.round(performance.now() - started)));
}
