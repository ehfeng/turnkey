import {DesignError} from './design.mjs';

// Keep the HTTP viewer and MCP controls on the same finite set of camera views.
const scopePattern = /^(?:house|(?:room|level)\/[^/\\?#\s\x00-\x1f\x7f](?:[^/\\?#\x00-\x1f\x7f]*[^/\\?#\s\x00-\x1f\x7f])?)$/u;
export const viewFields = {
  scope:{type:'string', pattern:scopePattern.source, maxLength:1030, default:'house',
    description:'Select house, room/<roomId> or level/<levelId> using a stable ID from this revision.'},
  angle:{type:'integer', enum:[0,45,90,135,180,225,270,315], default:0,
    description:'Orbit angle in degrees from the initial view.'},
  zoom:{type:'number', enum:[1,1.5,2], default:1, description:'Zoom relative to the fitted view.'},
  width:{type:'integer', enum:[640,1280], default:640, description:'Image width in pixels.'},
};

export function parseView(options = {}) {
  const invalid = (message, path = '') => {
    throw new DesignError(400, 'invalid_arguments', message, {path, documentationTopic:'render_view'});
  };
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid('Expected view options.');
  for (const key of Object.keys(options)) {
    if (!Object.hasOwn(viewFields,key)) invalid('Unknown view option.', '/'+key);
  }
  const view = {};
  for (const [key,field] of Object.entries(viewFields)) {
    const value = Object.hasOwn(options,key) ? options[key] : field.default;
    const valid = field.enum ? field.enum.includes(value)
      : typeof value === 'string' && value.length <= field.maxLength && scopePattern.test(value);
    if (!valid) {
      invalid(field.enum ? 'Choose '+key+' from '+field.enum.join(', ')+'.' : field.description, '/'+key);
    }
    view[key] = value;
  }
  return view;
}
