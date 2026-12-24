// Bump when the default framing or wall visibility calculation changes.
const storageKey = 'turnkey:framing:v2';
const lifetime = 90 * 24 * 60 * 60 * 1000;
const maxChars = 65536;
const disabled = {get:()=>null, set(){}};

function recent() {
  try {
    const value = localStorage.getItem(storageKey);
    if (!value || value.length > maxChars) return [];
    const rows = JSON.parse(value), now = Date.now();
    return rows.filter(row=>Number.isFinite(row?.time) && row.time <= now && now-row.time < lifetime);
  } catch { return []; }
}

export function createFramingCache(output, state) {
  if (output.origin !== location.origin || output.search || output.hash ||
      !/^\/api\/public\/[A-Za-z0-9_-]{1,128}\/preview\/[a-f0-9]{64}\/$/.test(output.pathname)) return disabled;
  const {model, design} = state;
  const walls = new Set((model.walls ?? []).map(wall=>wall.id));
  function key(roomId, levelId) {
    // A furniture draft can replace the design in the same viewer.
    if (state.model !== model || state.design !== design) return null;
    return output.pathname + (roomId ? 'room/'+roomId : levelId ? 'level/'+levelId : 'house');
  }
  function framing(row, includeWalls) {
    const {center, radius, fadedWalls} = row ?? {};
    if (!Array.isArray(center) || center.length !== 3 ||
        !center.every(n=>Number.isFinite(n) && Math.abs(n) <= 1e6) ||
        !Number.isFinite(radius) || radius <= 0 || radius > 1e6) return null;
    const result = {center,radius};
    if (includeWalls && Array.isArray(fadedWalls)) {
      result.fadedWalls = [...new Set(fadedWalls.filter(id=>walls.has(id)))];
    }
    return result;
  }
  return {
    get(roomId, levelId, aspect) {
      const view = key(roomId,levelId);
      if (!view) return null;
      // The sphere fits any viewport. Only the cutaway depends on aspect.
      const row = recent().find(row=>row.view === view);
      return framing(row,Number.isFinite(aspect) && aspect > 0 && row?.aspect === aspect);
    },
    set(roomId, levelId, aspect, frame) {
      const view = key(roomId,levelId);
      if (!view || !Number.isFinite(aspect) || aspect <= 0) return;
      const value = framing(frame,true);
      if (!value) return;
      const rows = recent().filter(row=>row.view !== view).slice(0,31);
      rows.unshift({view,aspect,time:Date.now(),...value});
      try {
        let json = JSON.stringify(rows);
        while (json.length > maxChars && rows.length > 1) {
          rows.pop();
          json = JSON.stringify(rows);
        }
        if (json.length <= maxChars) localStorage.setItem(storageKey,json);
      } catch { /* Storage is optional, including in private browsing. */ }
    },
  };
}
