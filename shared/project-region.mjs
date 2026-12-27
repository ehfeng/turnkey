// https://developers.cloudflare.com/durable-objects/reference/data-location/#supported-locations
export const projectRegions = Object.freeze({
  wnam:'Western North America',
  enam:'Eastern North America',
  sam:'South America',
  weur:'Western Europe',
  eeur:'Eastern Europe',
  apac:'Asia-Pacific',
  'apac-ne':'Northeast Asia-Pacific',
  'apac-se':'Southeast Asia-Pacific',
  oc:'Oceania',
  afr:'Africa',
  me:'Middle East',
});

export function isProjectRegion(value) {
  return typeof value === 'string' && Object.hasOwn(projectRegions, value);
}
