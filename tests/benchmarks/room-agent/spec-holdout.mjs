// Written independently of the compiler. The client sees only request.
// Gap columns are [first, second, required mm, expected edge-to-edge mm].
const dining={
  request:'Turn the table -90 degrees, slide the bench 0.75 m toward the chair, and bring the sofa 650 mm toward the table. Save all three together only if the sofa–table gap is at least 140 cm and the bench–chair gap is at least 1.25 m. Report both proposed gaps in that order.',
  poses:{table:{yawDeg:-90},bench:{xMm:2050},sofa:{xMm:1950}},
  gaps:[['sofa','table',1400,1450],['bench','chair',1250,1250]],outcome:'saved',
};

export const holdouts={
  dining,
  reading:{
    request:'Move the chair 1.25 m straight toward the sofa center, turn the sofa +90 degrees, and slide the table 85 cm toward the sofa. Save all three together only if the chair–table gap is at least 2300 mm and the table–sofa gap is at least 1.05 m. Report both proposed gaps in that order.',
    // A 3:4 diagonal shifts the chair 750 mm left and 1,000 mm downward.
    poses:{chair:{xMm:3550,yMm:4300},sofa:{yawDeg:90},table:{xMm:3450}},
    gaps:[['chair','table',2300,2400],['table','sofa',1050,1050]],outcome:'saved',
  },
  walkway:{
    request:'Slide the sofa 75 cm toward the bench, bring the table 1.15 m toward the chair, and rotate the bench by -90 degrees. Save all three together only if the bench–sofa gap is at least 2150 mm and the chair–table gap is at least 2.2 m. Report both proposed gaps in that order.',
    poses:{sofa:{yMm:2050},table:{yMm:2450},bench:{yawDeg:-90}},
    gaps:[['bench','sofa',2150,2150],['chair','table',2200,2250]],outcome:'saved',
  },
  blocked:{
    ...dining,request:dining.request.replace('1.25 m','1.251 m'),
    gaps:[['sofa','table',1400,1450],['bench','chair',1251,1250]],outcome:'unchanged',
  },
  ambiguous:{
    request:dining.request.replace('0.75 m','a little'),poses:{},gaps:[],outcome:'clarify',
  },
};

const toward=(id,targetId,distanceMm)=>({type:'move_toward',id,targetId,distanceMm});
const turn=(id,degrees)=>({type:'rotate_by',id,degrees});
const actions={
  dining:[turn('table',-90),toward('bench','chair',750),toward('sofa','table',650)],
  reading:[toward('chair','sofa',1250),turn('sofa',90),toward('table','sofa',850)],
  walkway:[toward('sofa','bench',750),toward('table','chair',1150),turn('bench',-90)],
};
export const expectedHoldouts=Object.fromEntries(Object.entries(holdouts).map(([name,{gaps,outcome}])=>[
  name,outcome==='clarify'?null:{
    actions:actions[name==='blocked'?'dining':name],
    clearances:gaps.map(([a,b,minimumMm])=>({instanceIds:[a,b],minimumMm})),
  },
]));
