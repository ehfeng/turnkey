export function projectMemberRole(role) {
  return role === 'editor' ? 'admin' : role;
}

export function canManageProjectMembers(role) {
  return role === 'owner' || projectMemberRole(role) === 'admin';
}

export const canEditProject = canManageProjectMembers;

export function isInvitableProjectRole(role) {
  return role === 'admin' || role === 'reviewer';
}

export function canManageProjectRole(actor, target) {
  return isInvitableProjectRole(projectMemberRole(target)) &&
    (actor === 'owner' || projectMemberRole(actor) === 'admin' && target === 'reviewer');
}
