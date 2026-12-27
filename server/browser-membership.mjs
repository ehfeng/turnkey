// Reauthorize after a potentially slow upload or selection. A signed-in
// account must still hold the same session and membership. Never retry a
// failed session check with the subject alone.
export async function recheckBrowserMember(directory, subject, projectId, sessionDigest) {
  if (sessionDigest === undefined) return directory.membership(subject, projectId);
  const project = await directory.projectById(projectId, {sessionDigest});
  return project?.id === projectId && project.member?.subject === subject ? project.member : null;
}
