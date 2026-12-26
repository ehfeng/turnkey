// Keep only an event reference in the durable outbox. A retry rechecks the
// current invitation, recipient and permissions before it can send mail.
export function createShareEmail({run, first, env, storage, now}) {
  run(`CREATE TABLE IF NOT EXISTS share_outbox (
    id TEXT PRIMARY KEY, home TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,
    due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(home,kind,ref))`);
  run('CREATE INDEX IF NOT EXISTS share_outbox_due ON share_outbox(due)');
  run('CREATE TABLE IF NOT EXISTS share_limits (subject TEXT PRIMARY KEY, started INTEGER NOT NULL, sent INTEGER NOT NULL)');
  const enabled = () => typeof env.EMAIL?.send === 'function' && typeof env.SHARE_EMAIL_FROM === 'string' &&
    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(env.SHARE_EMAIL_FROM);
  const permission = role => role === 'contributor' ? 'Can edit' : 'Can view';

  function queue(subject, home, kind, ref) {
    if (!enabled()) throw Object.assign(Error('Email delivery is unavailable.'),{status:503,code:'email_unavailable'});
    // Limit the number of outbound messages one account can trigger even
    // across projects. A duplicate pending request never gets this far.
    const at = now();
    run('DELETE FROM share_limits WHERE started<=?', at - 3600000);
    const row = first(`INSERT INTO share_limits VALUES (?,?,1)
      ON CONFLICT(subject) DO UPDATE SET sent=sent+1 RETURNING sent`,subject,at);
    if (row.sent > 60) throw Object.assign(Error('Too many notifications. Try again later.'),{status:429,code:'rate_limited'});
    run('INSERT OR REPLACE INTO share_outbox(id,home,kind,ref,due) VALUES (?,?,?,?,?)', crypto.randomUUID(),home,kind,ref,at);
  }

  function message({home,kind,ref}) {
    const project = first('SELECT name FROM homes WHERE id=? AND ready=1',home);
    if (!project) return null;
    const base = env.IDENTITY_ORIGIN+'/s/';
    if (kind === 'invite') {
      const row = first(`SELECT i.*, c.email AS sender FROM share_invitations i
        JOIN share_contacts c ON c.subject=i.inviter
        JOIN home_members m ON m.subject=i.inviter AND m.home=i.home AND m.role='owner'
        WHERE i.home=? AND i.email_hash=?`,home,ref);
      if (!row) return null;
      return {to:row.email, subject:'Invitation to a Turnkey project',
        text:`${row.sender} invited you to ${project.name} on Turnkey.\n\nAccess level — ${permission(row.role)}\n\nOpen the invitation and sign in with this email address to accept.\n${base}${row.share}`};
    }
    const row = first(`SELECT r.*, c.email FROM share_requests r JOIN share_contacts c ON c.subject=r.subject
      WHERE r.home=? AND r.id=? AND r.state=?`,home,ref,kind);
    if (!row) return null;
    if (kind === 'pending') {
      const owner = first(`SELECT c.email FROM home_members m JOIN share_contacts c ON c.subject=m.subject
        WHERE m.home=? AND m.role='owner' ORDER BY m.joined LIMIT 1`,home);
      if (!owner) return null;
      return {to:owner.email, subject:'Turnkey access request',
        text:`${row.email} requested access to ${project.name}.${row.note ? '\n\nTheir note\n'+row.note : ''}\n\nReview this request on Turnkey.\n${base}${row.share}?request=${row.id}`};
    }
    if (kind === 'declined') return {to:row.email,subject:'Turnkey access request declined',
      text:'Your request for access was declined.\n\nView your request.\n'+base+row.share};
    const member = first('SELECT role FROM home_members WHERE subject=? AND home=?',row.subject,home);
    if (!member) return null;
    return {to:row.email,subject:'Turnkey access request approved',
      text:`You now have access to ${project.name}.\n\nAccess level — ${permission(member.role)}\n\nOpen the shared view.\n${base}${row.share}`};
  }

  async function schedule() {
    const {due} = first('SELECT MIN(due) AS due FROM share_outbox');
    if (due !== null) await storage.setAlarm(due);
  }

  // https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
  // https://developers.cloudflare.com/durable-objects/api/alarms/
  async function alarm() {
    for (let i=0;i<20;i++) {
      const row = first('SELECT * FROM share_outbox WHERE due<=? ORDER BY due LIMIT 1',now());
      if (!row) break;
      const mail = message(row);
      if (mail) {
        try {
          const result = await env.EMAIL.send({from:env.SHARE_EMAIL_FROM, ...mail});
          if (typeof result?.messageId !== 'string' || !result.messageId) throw Error('No email receipt.');
        } catch (err) {
          if (row.attempts < 8) {
            run('UPDATE share_outbox SET attempts=attempts+1,due=? WHERE id=?', now()+30000*2**row.attempts,row.id);
            continue;
          }
          // Never log a recipient, project, link, note or provider error text.
          console.warn('Turnkey sharing email retries exhausted', row.kind);
        }
      }
      // A resend may have replaced this event during the network request.
      run('DELETE FROM share_outbox WHERE id=?',row.id);
    }
    await schedule();
  }
  return {enabled,queue,schedule,alarm};
}
