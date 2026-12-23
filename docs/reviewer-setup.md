# Review Turnkey with Maple House

## Instructions for the reviewer

1. Open [reviewer sign-in](https://turnkey.place/auth/reviewer) in a fresh browser profile. Enter the credentials from the private review fields. You do not need Google, a phone or an email code.
2. Check that the only home shown is **Maple House**. Return to the Turnkey connection in the same browser. If you started from the plugin, expand **Reviewer sign-in** under the Google button and sign in there instead.
3. On the consent page check for **read-only access to the synthetic Maple House sample**, then allow the connection. If a personal account or broader permissions appear, cancel and restart in a clean profile.
4. Run the [review cases](chatgpt-plugin.md#walkthrough-and-evidence) in fresh chats. The main branch reports `canEdit: false`. Entry contains Study (12 m²) and Reading nook (6 m²). The latest saves are **Add a study window** and **Add a reading nook**, newest first.
5. To end the browser session, use **Sign out of reviewer access** on the [sample page](https://turnkey.place/auth/reviewer/home). To end the plugin authorization, disconnect Turnkey in the client.

## Operator setup

This optional login is disabled by default. Deploy the account app with reviewer restrictions before enabling the matching home directory and native coordinator. Keep the original project and native home storage separate. The private directory binding must expose `reviewerSession`. No viewer or compute changes are required.

Generate a random 32-byte credential encoded as unpadded base64url. Keep the 43-character value in private credential storage. Configure only the lowercase hexadecimal SHA-256 digest of that exact string as `REVIEWER_PASSWORD_SHA256` on the home directory. Use a fresh credential on rotation. Never use a human password. Keep the credential and digest out of Git, build artifacts, logs, screenshots and URLs. Enter the username `reviewer`, password, login URL and instructions only in the private portal fields.

The directory provisions the isolated sample on first login. It grants no account membership. Browser access expires after eight hours. The account issuer limits OAuth access to `turnkey:read` even when a client requests both scopes. The native project catalog can include write operations, which the coordinator denies. Account management, public design and event tools are unavailable in this role. Use a separate authorized scan account with representative synthetic homes to check the full catalog before submission.

Run `node --test tests/reviewer-*.test.mjs tests/chatgpt-review.test.mjs` with `PLAYWRIGHT_MODULE=playwright-core` and Chromium installed. Verify production in a clean profile and test tool selection in the intended host. Preserve access during review and subsequent checks. To revoke reviewer access, remove or replace the digest on the directory and verify the old session and token fail. Update the private review fields for any new credential before resubmission. Disable access before rolling back to a build without reviewer restrictions.
