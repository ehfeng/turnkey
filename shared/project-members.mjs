export function projectMemberRole(role) {
  return role === 'editor' ? 'admin' : role;
}

export function canManageProjectMembers(role) {
  return role === 'owner' || projectMemberRole(role) === 'admin';
}

// Legacy editors retain their admin rights. New "Can edit" invitations must
// never delegate the ability to invite or remove other people.
export function canEditProject(role) {
  return role === 'contributor' || canManageProjectMembers(role);
}

export function isInvitableProjectRole(role) {
  return role === 'admin' || role === 'contributor' || role === 'reviewer';
}

export function canManageProjectRole(actor, target) {
  return isInvitableProjectRole(projectMemberRole(target)) &&
    (actor === 'owner' || projectMemberRole(actor) === 'admin' && target === 'reviewer');
}
