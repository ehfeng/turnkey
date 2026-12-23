# Review Turnkey with Maple House

## Instructions for the reviewer

1. Open [reviewer sign-in](https://turnkey.place/auth/reviewer) in a fresh browser profile. Enter the credentials from the private review fields. You do not need Google, a phone or an email code.
2. Check that the only home shown is **Maple House**. Return to the Turnkey connection in the same browser. If you started from the plugin, expand **Reviewer sign-in** under the Google button and sign in there instead.
3. Check that the consent page names **a separate disposable copy of the synthetic Maple House sample** or offers read-only access to the sample. Allow the connection. If personal homes or home management appear, cancel and restart in a clean profile.
4. Run the [review cases](chatgpt-plugin.md#walkthrough-and-evidence) in fresh chats. The main branch reports `canEdit: false`. Entry contains Study (12 m²) and Reading nook (6 m²). The latest saves are **Add a study window** and **Add a reading nook**, newest first.
5. To test editing on a copy, ask “Create a new branch from Maple House main called Window option. Raise the Study window sill to 900 mm on that branch only.” Inspect the new branch and confirm main is unchanged. The sample page always shows the original. Each connection has its own copy, which resets after 24 hours. Use synthetic data only.
6. To end the browser session, use **Sign out of reviewer access** on the [sample page](https://turnkey.place/auth/reviewer/home). To end the plugin authorization, disconnect Turnkey in the client.

## Operator setup

This optional login is disabled by default. Deploy the account app with reviewer restrictions before enabling the matching home directory and native coordinator. Keep the original project and native home storage separate. The private directory binding must expose `reviewerSession`. No viewer or compute changes are required.

Generate a random 32-byte credential encoded as unpadded base64url. Keep the 43-character value in private credential storage. Configure only the lowercase hexadecimal SHA-256 digest of that exact string as `REVIEWER_PASSWORD_SHA256` on the home directory. Use a fresh credential on rotation. Never use a human password. Keep the credential and digest out of Git, build artifacts, logs, screenshots and URLs. Enter the username `reviewer`, password, login URL and instructions only in the private portal fields.

The directory provisions the isolated sample on first login. It grants no account membership. Browser access expires after eight hours. The account issuer grants `turnkey:write` to a reviewer only after explicit consent for the [configured directory listing](hosted-worker.md#chatgpt-directory-sign-in). All other reviewer grants keep their original read-only access. Each new write grant uses a separate, unregistered SQLite coordinator. Refreshing a token keeps the same copy. A [Durable Object alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) clears the copy 24 hours after first use. The next request enforces the same deadline even if the alarm is late.

On a copy, `list_branches` with `includeAccess` identifies editable branches. Use `create_branch` from the main head and `apply_project_edits` on the new branch. Limits are 32 successful writes per copy, at most 10 edits per batch and 8 KiB per write. Use `get_model_documentation` for supported tools. The restricted catalog excludes account management, uploads, publishing, shared designs and events. Check the portal inventory against the intended listing. A scan with this role covers only the exposed tools.

Run `node --test tests/reviewer-*.test.mjs tests/chatgpt-review.test.mjs` with `PLAYWRIGHT_MODULE=playwright-core` and Chromium installed. Verify production in a clean profile and test tool selection in the intended host. Preserve access during review and subsequent checks. To revoke reviewer access, remove or replace the digest on the directory and verify the old session and token fail. Update the private review fields for any new credential before resubmission. Disable access before rolling back to a build without reviewer restrictions.
