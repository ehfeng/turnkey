import {mcpVersion} from './mcp-catalog.mjs';

export function elapsedMs(started) {
  return Math.min(3_600_000, Math.max(0, Math.round(performance.now() - started)));
}

// Callers supply only fixed labels, flags and measurements. Never pass
// request, result, error, or compiler profile objects through this boundary.
export function logPerformance(event, started, fields) {
  try {
    console.info({event, version:mcpVersion, durationMs:elapsedMs(started), ...fields});
  } catch {
    // Observability must never change the outcome of an edit or preview.
  }
}
