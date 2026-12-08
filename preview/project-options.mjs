import project from 'virtual:turnkey-project';

export function isExistingConditionOption(option) {
  return typeof option === 'string' && option.length > 0 && option === project.existingConditionOption;
}
