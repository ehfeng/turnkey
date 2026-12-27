import {escapeHtml as escape} from '../shared/html.mjs';

// Operator details belong to the deployment. Unapproved copies are for local preview only.
export function policySettings(input, {draft = false} = {}) {
  if (!draft && input?.approved !== true) throw Error('Public policies require operator approval.');
  const result = {};
  for (const key of ['operator','effectiveDate','retention','terms']) {
    const value = typeof input?.[key] === 'string' ? input[key].trim() : undefined;
    if (!value && draft) continue;
    if (!value || value.length > 2000 || /[\x00-\x1f]/.test(value)) throw Error('Invalid policy field '+key);
    result[key] = value;
  }
  for (const key of ['contact','support']) {
    const email = input?.[key];
    if (email === undefined && (draft || key === 'support')) continue;
    if (typeof email !== 'string' || email.trim().length > 254 || !/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(email.trim()))
      throw Error('Invalid policy '+key);
    result[key] = email.trim();
  }
  if (result.effectiveDate && (!/^\d{4}-\d\d-\d\d$/.test(result.effectiveDate) ||
      !Number.isFinite(Date.parse(result.effectiveDate)) || new Date(result.effectiveDate).toISOString().slice(0,10) !== result.effectiveDate))
    throw Error('Invalid policy effective date');
  if (!draft) result.approved = true;
  return result;
}

const mailLink = email => '<a href="mailto:'+escape(email)+'">'+escape(email)+'</a>';

export function supportSection(settings) {
  if (settings?.approved !== true || !settings.support) return '';
  return `<section id="support">
    <h2>Support</h2>
    <p>${escape(settings.operator)} operates Turnkey. For help with setup or a home, email ${mailLink(settings.support)}. For privacy and deletion requests, email ${mailLink(settings.contact)}.</p>
    <p>Include the step that failed and any error message. Leave out private plans, sign-in codes and account tokens.</p>
  </section>`;
}

export function policyContent(kind, settings, {draft = false} = {}) {
  const operator = escape(settings.operator || '[Operator]');
  const contact = settings.contact ? mailLink(settings.contact) : '[Private contact]';
  const support = settings.support ? mailLink(settings.support) : contact;
  const privacy = kind === 'privacy';
  const title = privacy ? 'Privacy policy' : 'Terms of use';
  const intro = privacy
    ? operator+' operates Turnkey. This policy explains what happens to your information when you plan a home on the website or connect an assistant such as ChatGPT or Codex.'
    : 'These terms cover your use of Turnkey, operated by '+operator+', on the website and through connected assistants. Please read them before adding a plan or connecting your account.';
  const sections = privacy ? [
    ['account','Account and sign-in', [
      'Turnkey uses your Google account identifier to sign you in and check which homes you can open. If invitations are pending, Turnkey can ask Google for your verified email address and match a hash of it against invitations. You can set a display name and choose a collaborator icon.',
      'To help place new home databases, Turnkey saves the first broad region it can estimate when you sign in with Google. Cloudflare estimates your location from your IP address. Turnkey saves only the region code for this purpose and clears it when you delete your account.',
      'When someone invites you to a project, Turnkey stores the email address they enter. Owners and admins of that project can see it while the invitation is pending and after you join through it. Turnkey removes the address from active records when the invitation is canceled, your membership is removed, or your account or the home is deleted. An invitation hash can remain to prevent reuse.',
      'When email sharing is enabled, Turnkey keeps your verified Google email for invitations and notifications until the address changes or you delete your account. If you request access, owners can see your email and optional note. Turnkey clears the note when an owner decides. Cloudflare delivers these messages. Recipients can keep copies.',
      'Turnkey uses cookies to complete sign-in and keep your session active. The sign-in step expires after 10 minutes. A browser session lasts up to 30 days unless you sign out earlier.',
    ]],
    ['designs','Your plans and designs', [
      'When you create a home, Turnkey asks Cloudflare to place its database near the region you choose. Without a choice, the website first estimates your region from your current connection. If that fails or you use a connected assistant, Turnkey uses your saved sign-in region or, if unavailable, Western North America.',
      'Turnkey clears the automatic region from the project request when creation finishes. It keeps an explicit region choice to handle retries until you delete the home or your account. Performance reports record how the region was chosen without naming the region.',
      'Turnkey stores the material you add to a home, including floor plans, photos, measurements, reference links, design files, notes and saved versions. It uses this information to build previews, calculate dimensions, compare changes and let you work with others.',
      'Members of a home can see its permit reports, notes and corrections. An owner can choose to contribute past and future review times to shared estimates. This is off by default. Turnkey uses the jurisdiction, permit type, review pathway, elapsed days and whether a response arrived. Keep identifying details out of the categories. Turnkey keeps a private link to the home so it can remove contributions. Other homes see aggregate estimates only. An owner can stop sharing at any time and remove these contributions from future estimates.',
      'A floor plan can reveal private details about where you live. Remove addresses, access codes and other identifying details before uploading a file. Earlier versions can contain information that you remove from the latest design.',
    ]],
    ['access','Who can see your data', [
      'People with access to a home can see shared designs and history. When you have the interactive viewer open, other signed-in members of that home can see your display name, your collaborator icon and that you are present. Members viewing the same version can follow your view of the design. During an invited review, participants may see your name, collaborator icon, role and cursor. Proposals and comments can be visible to the other participants in a design request.',
      'A shared view saves the version and camera or plan position. Joining through an invitation or approved request gives access to the whole project. If an owner enables Anyone with the link, anyone holding that link can see and copy the saved image. Revocation stops new loads. Downloaded images and third-party previews can remain.',
      'If you publish a design, people outside the home can view and copy the shared snapshot, including room names, dimensions, openings and furnishings. Withdrawing it stops new access through that publication. Copies, forks and previously delivered files may remain.',
      'Google provides sign-in. Cloudflare runs the hosted service and stores project records, files and previews. Turnkey processes technical information such as request identifiers, project and revision IDs, timing and errors to operate and troubleshoot the service.',
      'When you open a project as a signed-in member, the viewer can send Turnkey a summary of loading times and animation delays. These summaries exclude design content, project identifiers and camera positions.',
      'If you email us, we use your address and message to answer your request. Please leave private designs and sign-in details out of email.',
      'Turnkey does not use your designs for advertising or to train AI models. The services you choose to connect have their own data policies.',
    ]],
    ['assistants','Connected assistants', [
      'When you authorize an assistant, it sends Turnkey the inputs for the tools it calls, which can include files, project identifiers and proposed edits. Turnkey returns the requested results, such as home links, room dimensions, design details and previews. An enabled event subscription can also send design request activity to the subscribed service.',
      'Account access covers current and future homes you can open. Read access lets the assistant inspect those homes. Write access can also let it save changes or manage homes within your permissions. The assistant provider handles the information it receives under its own policies.',
      'You can disconnect the integration in your assistant’s settings. Signing out of Turnkey ends your browser session separately. An authorization lasts up to 90 days. Access tokens last one hour and replacement refresh tokens last up to 30 days within that authorization.',
    ]],
    ['retention','Retention and deletion', [
      'Unused uploads normally become eligible for cleanup 24 hours after upload. Uploading the same file again can restart that period. Saved designs, earlier revisions and pending merges can keep a file in the project.',
      'Turnkey keeps active and archived homes, files and revision history until they are deleted. Archiving preserves the design. To permanently delete a Turnkey-managed home, an owner can ask a connected assistant to prepare deletion, approve it on the signed-in Turnkey page and have the assistant finish within the 10-minute confirmation window.',
      'Once deletion starts, access is blocked. On success, Turnkey removes the home’s design records and revisions from its active database and clears its uploads and previews from the storage connected to that home. A failed deletion may leave files in storage until the owner retries. Contact us if you do not receive confirmation.',
      'A project identifier and hashed retry records remain without a scheduled expiry to prevent accidental recreation. Deleting one home leaves the account and other homes intact. Externally managed projects, older disconnected storage, independent backups, copies kept by others and data already sent to an assistant are outside this process.',
      'Removing a branch leaves its saved revisions in history. Turnkey has no automatic expiry for account profiles or pending invitations. Expired login and authorization records can remain until later activity triggers cleanup.',
      'Cloudflare’s SQLite recovery history can cover the previous 30 days. A browser may cache public geometry and saved public view settings for up to 90 days. Local drafts may remain after sign-out. Clear site data to remove local copies from your browser.',
      settings.retention ? escape(settings.retention) : '<strong>For review</strong> — Confirm how long diagnostic logs and any independent backups are kept, and how account deletion requests are handled.',
    ]],
    ['choices','Your choices', [
      'To delete your Turnkey account, sign in, open the account menu and choose <a href="/auth/delete-account">Delete account</a>. Confirm on the website. If you are a home’s only owner, arrange another owner or delete that home separately first. This includes archived homes.',
      'Account deletion removes your profile and home memberships and revokes Turnkey account sessions and assistant grants issued by the home directory. Other members keep shared designs, contributions and history. Records used to prevent invitation reuse can remain. Deletion leaves your Google account, assistant chats and separately managed project access intact. Contact us for help with an older project login.',
      'You can change your display name and collaborator icon, manage sharing and disconnect an assistant. For help accessing, correcting or deleting information, including an account or an externally managed home, email '+contact+'. Describe what you want to change. Please keep private floor plans, passwords and authorization codes out of support requests.',
    ]],
  ] : [
    ['account','Using your account', [
      'Use an account you control and keep your sign-in details private. Open or edit a home only when you have permission. If you use Turnkey for someone else, make sure you have authority to act for them.',
      'Use Turnkey for lawful design and planning. Do not bypass access controls, disrupt the service or use a shared design to identify or harm its occupants.',
    ]],
    ['materials','Your material', [
      'You keep the rights you have in the plans, images and other material you supply. Only share content you have permission to use, including plans prepared by a designer or architect.',
      'You give Turnkey permission to store, process, display and share that material as needed to provide the service, generate previews, maintain saved versions and carry out the sharing choices you make.',
    ]],
    ['sharing','Sharing and assistants', [
      'Review permissions before inviting a collaborator or authorizing an assistant. An account connection can cover every home you can access, including future homes. An assistant with write access can make changes within the permissions you grant. Review proposed changes and compare versions before accepting them.',
      'Public designs can be copied and adapted by others. Avoid publishing sensitive layouts or identifying details. Withdrawing a publication cannot recall copies already made. Other services you connect have their own terms and privacy practices.',
    ]],
    ['planning','Check before you build', [
      'Turnkey is a planning tool. Models, measurements, quantities, estimates and assistant suggestions can be incomplete or wrong. Verify dimensions on site and check product specifications before ordering or starting work.',
      'A preview does not certify structural safety, legal boundaries, building code compliance or permit requirements. Consult qualified professionals for construction, electrical, plumbing and other safety decisions.',
    ]],
    ['changes','Your projects and access', [
      'Keep separate copies of important plans. A home owner may change access, archive a home or permanently delete a managed home for everyone. Confirming deletion and completing the request removes the design and saved history from the active service.',
      settings.terms ? escape(settings.terms) : '<strong>For review</strong> — Confirm eligibility, any fees, how access or terms may change and any location-specific consumer protections.',
    ]],
    ['contact','Contact', [
      'For help with these terms or your account, contact '+operator+' at '+support+'. For data requests, email '+contact+' or read the <a href="/docs/privacy">privacy policy</a>.',
    ]],
  ];
  return {title, html:`<article class="guide">
    <p class="guide-label">${draft ? 'Draft · For review' : 'Effective '+escape(settings.effectiveDate)}</p>
    <h1>${title}</h1><p class="guide-intro">${intro}</p>
    <div class="guide-layout">
      <nav aria-label="On this page"><p class="guide-label">On this page</p>
        ${sections.map(([id,label])=>`<a href="#${id}">${label}</a>`).join('')}
      </nav>
      <div>${sections.map(([id,label,paragraphs])=>`<section id="${id}"><h2>${label}</h2>${paragraphs.map(p=>`<p>${p}</p>`).join('')}</section>`).join('')}</div>
    </div></article>`};
}
