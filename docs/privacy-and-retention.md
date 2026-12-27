# Turnkey privacy and retention review

These findings describe the hosted implementation and synthetic tests. They do not certify a production deletion or the configuration of an individual deployment.

## What the timers mean

| Data | Behavior | Evidence |
| --- | --- | --- |
| Google login and browser sessions | Login challenge lasts 10 minutes. Session lasts up to 30 days. Sign-out removes the session. Expired records are cleaned on later login starts. | [Account sign-in](../server/account-google.mjs) |
| Sharing contacts and requests | With email delivery configured, the directory retains the verified Google email until it changes or the account is deleted. The login email hash is tied to the session. Owners can review the requester’s address and optional note. A decision clears the note. Request state remains until removal, contact change or account or home deletion. | [Sharing directory](../server/share-directory.mjs) |
| Saved views and email | Private links store the revision, scope and camera or sheet coordinates until home deletion. Public JPEGs persist until revocation or home deletion. The outbox holds event references until sent, canceled or retries end. Delivered messages, cached previews and downloads can remain. | [Email outbox](../server/share-email.mjs) |
| Private project invitations | The entered email address is visible to owners and admins while the invitation is pending and after the recipient joins through it. Cancellation, member removal, account deletion for the recipient and home deletion clear the address from active records. An invitation hash can remain to prevent reuse. | [Invitation records](../server/project-directory.mjs) |
| Automatic project presence | The viewer disconnects when hidden. The server keeps the participant list and camera subscriptions in memory only. Existing connections can continue for up to 15 minutes after access changes. Each reconnect requires a new membership check. | [Project presence](../hosted/project-presence.mjs) and [viewer access](../hosted/worker-presence.mjs) |
| Connector access | Authorization lasts up to 90 days. Access tokens last one hour. Each rotated refresh token lasts up to 30 days within the grant. Expiry blocks access. Later activity cleans expired rows. | [OAuth](../server/project-oauth.mjs) |
| Unused uploads | Eligible for cleanup after 24 hours by default. Repeated uploads can extend this. The alarm sweeps in batches. Saved history or pending merges can preserve the asset without an expiry. | [Upload registry](../server/project-uploads.mjs) and [coordinator alarm](../server/project-coordinator.mjs) |
| Saved homes | No scheduled expiry. Archive suspends access. Removing a branch leaves revision records. Withdrawing a public snapshot can leave saved copies and forks. | [Directory](../server/project-directory.mjs), [branches](../server/project-store.mjs), [design requests](../server/design-requests.mjs) |
| Sign-in region | The directory saves the first region it can estimate from Cloudflare’s IP-based location at a successful Google sign-in. It stores only the coarse code for this purpose. Later sign-ins leave it unchanged. Deleting the account clears it. | [Account sign-in](../server/account-google.mjs), [account deletion](../server/home-directory.mjs) |
| Home region | A pending claim keeps its original hint until creation finishes, even across retries. The directory then clears the claim’s automatic hint. It retains an explicit choice until the creator deletes their account or the home is deleted. Timing events contain only the source of the hint. | [Creation claims](../server/project-directory.mjs), [measurements](performance.md#compare-regional-placement) |
| Permit observations | Members can see dated events, notes, authors and corrections until home deletion. Sharing defaults off. An owner can opt the home into shared estimates covering past and future review timing. The directory keeps consent receipts and a private mapping for removal. Withdrawal, archive, loss of the granting owner or deletion removes contributed samples from active aggregates. Previously returned estimates can persist with recipients. | [Project cases](../server/project-permits.mjs) and [directory](../server/work-history.mjs) |
| Renovation schedules | The project stores plan versions and retry receipts. Editors can revoke the shared calendar link. The coordinator stores the creator and a digest of the link key. Each feed request checks the creator's current edit access. Restoring that access can restore a link unless explicitly revoked. Subscribers can retain earlier events. | [Schedule storage](../server/project-renovation.mjs), [calendar](../server/renovation-calendar.mjs) |
| Deletion approvals | An owner has 10 minutes from preparation to approve and initiate deletion. Approval alone does not delete data. Expired requests cannot be used and may remain until replaced or cleared. | [Confirmation and deletion](../server/project-directory.mjs) |
| Account data | No timed profile expiry. Signed-in account deletion removes the profile, memberships, preferences, active creation claims, home deletion requests, sessions and directory-issued authorizations. Pending invitations, consumed invitation hashes, shared history and hashed home deletion receipts can remain. | [Account records](../server/home-directory.mjs) and [home records](../server/project-directory.mjs) |
| Copies outside active storage | SQLite-backed Durable Objects support [30 days of recovery history](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). This does not establish backup or diagnostic log retention. Public browser caches can last 90 days. Local drafts can survive sign-out. | [Browser caching](hosted-worker.md#browser-caching) |

## What confirmed deletion does

The owner prepares deletion through MCP, approves the exact home while signed in and completes the request with the assistant. The directory blocks access before cleanup. The [native coordinator](../server/project-app-coordinator.mjs) drains work, cancels the alarm, deletes and re-lists the home’s upload, project and output prefixes and removes project data tables. The directory verifies the receipt, clears home records and revokes project-specific authorization. A failed purge leaves the home inaccessible and requires an explicit retry. If the approval expires, start another confirmation. Never treat an inaccessible home as evidence of successful removal.

The deletion applies to managed native homes. It cannot erase copies already downloaded, external repositories, independent backups, disconnected storage or content retained by an assistant. An account-wide grant can still access other homes.

### Deleting an account

Sign in with Google and select **Delete account…** in the account menu. Only the [browser confirmation](../hosted/account-deletion-page.mjs) can initiate this operation. It checks the session, a time-limited confirmation and an exact phrase. The directory checks ownership again before committing. A sole owner must arrange another owner or separately confirm deletion of the home, including archived homes. Incomplete creation and deletion can also require resolution. Co-owners and editors keep access to their own accounts and the shared history.

The directory revokes its account and project OAuth grants, including refresh tokens. Separate legacy logins, external project credentials and messages already sent to another system are outside this operation. Known original-project members must contact the operator. Verify the request privately, check ownership and address both authorities before confirming removal. Check support correspondence, pending invitations and previous exports separately.

### Rollout and verification

Keep the original asset and output bucket bindings. Upgrade the self-service project coordinator and home directory before switching all app traffic to 0.38.0. The preview compiler needs no change. The first successful account deletion permanently disables older private RPCs that omit write credentials. Keep the directory and app on compatible versions from then on. A rollback to 0.36.0 would break profile and home writes and could restore access on older paths. Fix issues with a compatible release.

The coordinator records storage markers so an interrupted write followed by a bucket change cannot be mistaken for an empty store. Preserve those markers during migrations and exclude them from storage lifecycle expiry. A legacy project can lack conclusive evidence. Check the original buckets and any earlier deployment mappings before retrying. Never create a marker by hand to bypass a failed check.

Use only a disposable synthetic home for live deletion checks. Verify a saved revision, image and preview before initiating deletion. After a successful receipt, confirm the project ID is unavailable, its project-scoped grant no longer works, all four storage prefixes are empty and a different home remains accessible. [Deletion regression tests](../tests/home-purge.test.mjs) exercise interrupted operations and misconfigured storage locally.

## Review and publish the pages

Run `node .github/scripts/preview-policies.mjs` to write two offline HTML drafts to `dist/policies/`. The optional `TURNKEY_PUBLIC_POLICIES` JSON supplies the page text. Keep personal details outside source control. The preview always says **Draft**. Check the operator’s actual data use, retention periods, backup locations, support workflow and terms with the responsible reviewer before publishing. [OpenAI’s privacy guidelines](https://developers.openai.com/plugins/plugin-guidelines) require a published policy covering the plugin’s actual practices.

Set the following fields in the deployment profile’s `publicPolicies` object or the production Actions variable `TURNKEY_PUBLIC_POLICIES` as JSON. The text fields are plain text.

| Field | Value |
| --- | --- |
| `operator`, `contact` | Responsible person or business and email for private inquiries. Both appear publicly. |
| `support` | Optional public email for general support. Enables the publisher and contact section at `/docs/mcp#support`. Verify both mail routes first. |
| `effectiveDate` | Approved date in YYYY-MM-DD format |
| `retention` | Reviewed log and independent backup retention periods, account deletion process and any service-specific details |
| `terms` | Reviewed eligibility, fees, changes to access or terms and applicable protections |
| `approved` | Boolean true only after reviewing the complete text |

Without this setting, the routes and footer links are disabled. After deployment verify `/docs/privacy` and `/docs/terms` on the public account origin while signed out. Check the operator, contact, effective date and full text on both pages before adding their verified URLs to the plugin manifest.
