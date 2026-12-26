// All-day events use an exclusive end. Keep identifiers stable across moves,
// and omit free-form notes, dependencies and contact details from shared feeds.
const compact = date => date.replaceAll('-', '');
const escapeText = text => text.replace(/[\\,;]/g, '\\$&').replace(/\r\n?|\n/g, '\\n');

function fold(line) {
  let result = '', size = 0;
  for (const char of line) {
    const point = char.codePointAt(0);
    const bytes = point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
    if (size + bytes > 75) {
      result += '\r\n ';
      size = 1;
    }
    result += char;
    size += bytes;
  }
  return result;
}

export function renovationCalendar(projectId, {version, schedule}, now = new Date()) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Turnkey//Renovation//EN',
    'CALSCALE:GREGORIAN', 'X-WR-CALNAME:Renovation'];
  const stamp = now.toISOString().replace(/[-:]/g, '').slice(0,15)+'Z';
  for (const task of schedule.tasks) {
    const end = new Date(task.finish+'T00:00:00Z');
    end.setUTCDate(end.getUTCDate()+1);
    lines.push('BEGIN:VEVENT', 'UID:'+task.id+'.'+encodeURIComponent(projectId)+'@turnkey.place',
      'DTSTAMP:'+stamp, 'SEQUENCE:'+version,
      'DTSTART;VALUE=DATE:'+compact(task.scheduledStart),
      'DTEND;VALUE=DATE:'+compact(end.toISOString().slice(0,10)),
      'SUMMARY:'+escapeText((task.done ? '✓ ' : '')+task.title), 'CATEGORIES:'+task.kind.toUpperCase(),
      'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  return [...lines, 'END:VCALENDAR', ''].map(fold).join('\r\n');
}
