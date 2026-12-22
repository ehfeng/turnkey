// Use the same recognition before and after the hosted renderer removes private labels.
export function isSeatLabel(...labels) {
  const names = labels.filter(label => typeof label === 'string')
    .join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
  return /\b(?:bed|daybed|mattress|couch|sofa|loveseat|sectional)\d*\b/i.test(names)
    && !/\b(?:table|lamp|rug|nightstand|wall|floor|slab)\b/i.test(names);
}

export function isWalkSeat({name, userData = {}}) {
  const {walkSeat, furnitureName, itemId, turnkeyPlacement, designAssetRevision} = userData;
  return walkSeat === true || isSeatLabel(furnitureName, itemId, turnkeyPlacement?.id, designAssetRevision, name);
}
