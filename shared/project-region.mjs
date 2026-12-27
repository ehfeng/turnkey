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

// Use the browser's Cloudflare metadata at sign-in or creation. The account
// connector's network identifies the assistant's server, not the user.
// https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties
export function browserRegion(cf) {
  switch (cf?.continent) {
    case 'NA':
    case 'EU': {
      // Split the two continents with east/west hints approximately. Never
      // forward the coordinate or guess a coast from missing data.
      if (typeof cf.longitude !== 'string' || !/^[+-]?\d+(?:\.\d+)?$/.test(cf.longitude.trim())) return;
      const longitude = Number(cf.longitude);
      if (!Number.isFinite(longitude) || Math.abs(longitude) > 180) return;
      if (cf.continent === 'EU') return longitude < 16 ? 'weur' : 'eeur';
      return longitude < -100 || longitude > 170 ? 'wnam' : 'enam';
    }
    case 'AS':
      if (['JP','KR','TW'].includes(cf.country)) return 'apac-ne';
      if (['BN','ID','KH','LA','MM','MY','PH','SG','TH','TL','VN'].includes(cf.country)) return 'apac-se';
      if (['AE','BH','IL','IQ','IR','JO','KW','LB','OM','PS','QA','SA','SY','TR','YE'].includes(cf.country)) return 'me';
      return 'apac';
    case 'SA': return 'sam';
    case 'OC': return 'oc';
    case 'AF': return 'afr';
  }
}
