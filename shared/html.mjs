const entities = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};

// Safe in both text and quoted attribute values.
export const escapeHtml = value => String(value).replace(/[&<>"']/g, character => entities[character]);
