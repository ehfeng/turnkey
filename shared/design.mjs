// The persisted furniture schema uses project room coordinates in millimetres and plan yaw in degrees.
export class DesignError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function requiredDesignString(value, field, maxLength = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new DesignError(400, 'invalid_design', 'Invalid ' + field + '.');
  }
  return value;
}

export const designPoseFields = Object.freeze(['roomId', 'xMm', 'yMm', 'zMm', 'yawDeg', 'wallMount', 'supportInstanceId']);
export const designInstanceFields = Object.freeze(['id', 'assetRevision', ...designPoseFields]);

// Public snapshots deliberately project to these fields. At a project write
// boundary, reject unknown fields before that projection could discard them.
// A draft can be incomplete, so leave required fields to snapshot validation.
export function checkDesignFields(design) {
  function check(value, fields, path) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const key = Object.keys(value).find(key => !fields.includes(key));
    if (key !== undefined) {
      throw new DesignError(400, 'invalid_design', 'Unsupported furniture field: ' + key + '.', {
        path: path + '/' + key.replaceAll('~','~0').replaceAll('/','~1'), documentationTopic:'ownership',
      });
    }
  }
  check(design, ['schemaVersion', 'geometryRevision', 'instances'], '/design');
  if (Array.isArray(design?.instances)) {
    design.instances.forEach((row, index) => check(row, designInstanceFields, '/design/instances/' + index));
  }
}

export function normalizeWallMount(value) {
  if (!value || !['left', 'right'].includes(value.side) || Object.keys(value).some(key => !['wallId','side'].includes(key))) {
    throw new DesignError(400, 'invalid_design', 'A wall mount needs a wall ID and a left or right face.');
  }
  return {wallId:requiredDesignString(value.wallId,'mounting wall'),side:value.side};
}

export function normalizeDesignSnapshot(value) {
  if (value?.schemaVersion !== 1 || !Array.isArray(value.instances)) {
    throw new DesignError(400, 'invalid_design', 'Expected a version 1 design with furniture instances.');
  }
  const geometryRevision = requiredDesignString(value.geometryRevision, 'geometry revision', 1024);
  const ids = new Set();
  const instances = value.instances.map(row => {
    const id = requiredDesignString(row?.id, 'instance ID');
    if (ids.has(id)) throw new DesignError(400, 'duplicate_instance', 'Duplicate furniture instance: ' + id);
    ids.add(id);
    const instance = {
      id,
      roomId: requiredDesignString(row.roomId, 'room ID'),
      assetRevision: requiredDesignString(row.assetRevision, 'asset revision', 1024),
    };
    for (const field of ['xMm', 'yMm', 'zMm', 'yawDeg']) {
      if (!Number.isFinite(row[field])) throw new DesignError(400, 'invalid_design', 'Invalid ' + field + ' for ' + id + '.');
      instance[field] = row[field];
    }
    if (row.wallMount !== undefined) instance.wallMount = normalizeWallMount(row.wallMount);
    if (row.supportInstanceId != null) instance.supportInstanceId = requiredDesignString(row.supportInstanceId,'support instance ID');
    return instance;
  });
  return { schemaVersion: 1, geometryRevision, instances };
}
