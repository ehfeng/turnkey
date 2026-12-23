export const reviewerSubjectPrefix = 'turnkey:reviewer:';
export const isReviewerSubject = subject => typeof subject === 'string' && subject.startsWith(reviewerSubjectPrefix);

// Only the isolated coordinator allocated by the directory uses this ID range.
// An ID identifies the expected shape of a project, never permission to read it.
export function isReviewerHomeId(id) {
  return typeof id === 'string' && /^turnkey-reviewer-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}
