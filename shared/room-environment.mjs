export function validateRoomEnvironment(profile) {
  if (!profile || ![profile.sigma,profile.matteScale,profile.reflectiveMetalness].every(n=>Number.isFinite(n) && n>=0 && n<=1)) {
    throw Error('Specify room reflection blur, matte intensity scale and reflective metalness between zero and one.');
  }
}
