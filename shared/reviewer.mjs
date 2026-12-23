export const reviewerSubjectPrefix = 'turnkey:reviewer:';
export const isReviewerSubject = subject => typeof subject === 'string' && subject.startsWith(reviewerSubjectPrefix);

// Reserve both ID ranges at registration. A matching name alone never
// authorizes access, and the browser sample can never be an editable copy.
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const original = new RegExp('^turnkey-reviewer-'+uuid+'$');
const copy = new RegExp('^turnkey-reviewer-copy-'+uuid+'$');
export const isReviewerSeedId = id => typeof id === 'string' && original.test(id);
export const isReviewerCopyId = id => typeof id === 'string' && copy.test(id);
export const isReviewerHomeId = id => isReviewerSeedId(id) || isReviewerCopyId(id);
