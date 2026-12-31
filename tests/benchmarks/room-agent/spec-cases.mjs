import {inputCases, expectedInputs} from './input-cases.mjs';
import {holdouts, expectedHoldouts} from './spec-holdout.mjs';

// The same geometry, expressed without the controlled command structure.
// Report separately from the six explicit requests to make routing cost visible.
export const specCases={
  ...inputCases,...holdouts,
  casual:{
    ...inputCases.arrange,
    request:'Can you get the sofa 45 cm closer to the table, give the bench a +90 degree turn and pull the chair 60 cm toward the bench? Only save the set if there’s still 1.25 m or more between sofa and table and at least 1.8 m between bench and chair. How much room is left in each gap?',
  },
  conversational:{
    ...holdouts.reading,
    request:'Please bring the chair 125 cm directly toward the center of the sofa. Then rotate the sofa by +90° and nudge the table toward the sofa by 85 cm. I need at least 230 cm between chair and table and 105 cm between table and sofa. Save together only if both fit and tell me the two gaps.',
  },
};
export const keys={...expectedInputs,...expectedHoldouts,casual:expectedInputs.arrange,conversational:expectedHoldouts.reading};
