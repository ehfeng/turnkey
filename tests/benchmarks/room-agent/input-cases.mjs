import {cases} from './complex-fixture.mjs';

// Each trial starts with the same hosted sunroom. Exactly one proposed gap
// meets the minimum at equality, so a strict greater-than check would fail.
export const inputCases={
  arrange:cases.arrange,
  aisles:{
    request:'Bring the bench 1.2 m toward the sofa, rotate the sideboard by +90 degrees, and slide the chair 900 mm toward the table. Save all three together only if the bench–sofa gap is at least 2.1 m and the chair–table gap is at least 240 cm. Report both proposed gaps in that order.',
    poses:{bench:{yMm:4100},sideboard:{yawDeg:90},chair:{yMm:4400}},
    gaps:[['bench','sofa',2100,2100],['chair','table',2400,2500]],outcome:'saved',
  },
  corner:{
    request:'Move the sofa 1.5 m straight toward the chair center, move the table 100 cm toward the chair, and turn the chair -90 degrees. Save all three together only if the sofa–table gap is at least 80 cm and the table–chair gap is at least 2.3 m. Report both proposed gaps in that order.',
    poses:{sofa:{xMm:2200,yMm:2500},table:{yMm:2300},chair:{yawDeg:-90}},
    gaps:[['sofa','table',800,900],['table','chair',2300,2300]],outcome:'saved',
  },
};

// The runner exposes only the request. Check the decoded arguments against
// this key separately from checking the resulting poses and measured gaps.
const toward=(id,targetId,distanceMm)=>({type:'move_toward',id,targetId,distanceMm});
const turn=(id,degrees)=>({type:'rotate_by',id,degrees});
const actions={
  arrange:[toward('sofa','table',450),turn('bench',90),toward('chair','bench',600)],
  aisles:[toward('bench','sofa',1200),turn('sideboard',90),toward('chair','table',900)],
  corner:[toward('sofa','chair',1500),toward('table','chair',1000),turn('chair',-90)],
};
export const expectedInputs=Object.fromEntries(Object.entries(inputCases).map(([name,{gaps}])=>[name,{
  actions:actions[name],clearances:gaps.map(([a,b,minimumMm])=>({instanceIds:[a,b],minimumMm})),
}]));
