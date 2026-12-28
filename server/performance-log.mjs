import {mcpVersion} from './mcp-catalog.mjs';
import {elapsedMs} from './elapsed-ms.mjs';

export {elapsedMs};

// Callers supply only fixed labels, flags and measurements. Never pass
// request, result, error, or compiler profile objects through this boundary.
export function logPerformance(event, started, fields) {
  try {
    console.info({event, version:mcpVersion, durationMs:elapsedMs(started), ...fields});
  } catch {
    // Observability must never change the outcome of an edit or preview.
  }
}
