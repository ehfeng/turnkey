# Turnkey privacy and retention review

These findings describe the hosted implementation and synthetic tests. They do not certify a production deletion or the configuration of an individual deployment.

## What the timers mean

| Data | Behavior | Evidence |
| --- | --- | --- |
| Google login and browser sessions | Login challenge lasts 10 minutes. Session lasts up to 30 days. Sign-out removes the session. Expired records are cleaned on later login starts. | [Account sign-in](../server/account-google.mjs) |
| Connector access | Authorization lasts up to 90 days. Access tokens last one hour. Each rotated refresh token lasts up to 30 days within the grant. Expiry blocks access. Later activity cleans expired rows. | [OAuth](../server/project-oauth.mjs) |
| Unused uploads | Eligible for cleanup after 24 hours by default. Repeated uploads can extend this. The alarm sweeps in batches. Saved history or pending merges can preserve the asset without an expiry. | [Upload registry](../server/project-uploads.mjs) and [coordinator alarm](../server/project-coordinator.mjs) |
| Saved homes | No scheduled expiry. Archive suspends access. Removing a branch leaves revision records. Withdrawing a public snapshot can leave saved copies and forks. | [Directory](../server/project-directory.mjs), [branches](../server/project-store.mjs), [design requests](../server/design-requests.mjs) |
| Deletion approvals | An owner has 10 minutes from preparation to approve and initiate deletion. Approval alone does not delete data. Expired requests cannot be used and may remain until replaced or cleared. | [Confirmation and deletion](../server/project-directory.mjs) |
| Account data | No self-service account purge or fixed expiry for profile records and pending invitations. Home deletion removes that home’s invitations, memberships and preferences. Opaque deleted IDs and hashed retry records remain without a scheduled expiry. | [Account records](../server/home-directory.mjs) and [home records](../server/project-directory.mjs) |
| Copies outside active storage | SQLite-backed Durable Objects support [30 days of recovery history](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). This does not establish backup or diagnostic log retention. Public browser caches can last 90 days. Local drafts can survive sign-out. | [Browser caching](hosted-worker.md#browser-caching) |

## What confirmed deletion does

The owner prepares deletion through MCP, approves the exact home while signed in and completes the request with the assistant. The directory blocks access before cleanup. The [native coordinator](../server/project-app-coordinator.mjs) drains work, cancels the alarm, deletes and re-lists the home’s upload, project and output prefixes and removes project data tables. The directory verifies the receipt, clears home records and revokes project-specific authorization. A failed purge leaves the home inaccessible and requires an explicit retry. If the approval expires, start another confirmation. Never treat an inaccessible home as evidence of successful removal.

The deletion applies to managed native homes. It cannot erase copies already downloaded, external repositories, independent backups, disconnected storage or content retained by an assistant. An account-wide grant can still access other homes. A request for account deletion needs separate handling. Confirm identity privately and inventory the requester’s account records, grants and owned and shared homes before taking action.

### Rollout and verification

Keep the original asset and output bucket bindings. Upgrade the self-service project coordinator for storage checks and the public Worker for policy pages. The home directory and preview compiler require no code change for this release. The coordinator records storage markers so an interrupted write followed by a bucket change cannot be mistaken for an empty store. Preserve those markers during migrations and exclude them from storage lifecycle expiry. A legacy project can lack conclusive evidence. Check the original buckets and any earlier deployment mappings before retrying. Never create a marker by hand to bypass a failed check.

Use only a disposable synthetic home for live deletion checks. Verify a saved revision, image and preview before initiating deletion. After a successful receipt, confirm the project ID is unavailable, its project-scoped grant no longer works, all four storage prefixes are empty and a different home remains accessible. [Deletion regression tests](../tests/home-purge.test.mjs) exercise interrupted operations and misconfigured storage locally.

## Review and publish the pages

Run `node .github/scripts/preview-policies.mjs` to write two offline HTML drafts to `dist/policies/`. The optional `TURNKEY_PUBLIC_POLICIES` JSON supplies the page text. Keep personal details outside source control. The preview always says **Draft**. Check the operator’s actual data use, retention periods, backup locations, support workflow and terms with the responsible reviewer before publishing. [OpenAI’s privacy guidelines](https://developers.openai.com/plugins/plugin-guidelines) require a published policy covering the plugin’s actual practices.

Set the following fields in the deployment profile’s `publicPolicies` object or the production Actions variable `TURNKEY_PUBLIC_POLICIES` as JSON. The text fields are plain text.

| Field | Value |
| --- | --- |
| `operator`, `contact` | Responsible person or business and email for private inquiries. Both appear publicly. |
| `effectiveDate` | Approved date in YYYY-MM-DD format |
| `retention` | Reviewed log and independent backup retention periods, account deletion process and any service-specific details |
| `terms` | Reviewed eligibility, fees, changes to access or terms and applicable protections |
| `approved` | Boolean true only after reviewing the complete text |

Without this setting, the routes and footer links are disabled. After deployment verify `/docs/privacy` and `/docs/terms` on the public account origin while signed out. Check the operator, contact, effective date and full text on both pages before adding their verified URLs to the plugin manifest.
