# Prepare the Maple House reviewer account

Turnkey signs people in with Google. Set up an organization-controlled Google identity exclusively for this review. Sign in to the [Turnkey account site](https://turnkey.place/) in an isolated browser profile. Leave the home list empty. Keep personal projects, email and files out of the account.

Before sharing access, try the entire sign-in from a second clean profile. Reviewers need independent access without the operator’s phone, mailbox, approval or private network. If the identity provider challenges a new sign-in, resolve that with the account administrator before submitting. Keep the existing sign-in protections in place. Supply credentials and login steps only in the submission portal’s secure reviewer fields.

## Create the sample home

Start from a checkout of this repository with Node 22.12 or newer. Test the entire workflow locally without an external login first.

```sh
node --test tests/chatgpt-review*.test.mjs
```

Use an authorized OAuth client for the **dedicated reviewer identity** to obtain a short-lived account access token. Approve `turnkey:read`, `turnkey:write` and home management for the target account endpoint. A compatible CLI client can use the host’s [configured local OAuth callback](hosted-worker.md#enable-mcp-events). Use the access token for this resource only. The seed script cannot create a Google login or grant access on its own.

In a temporary terminal, supply the access token as `TURNKEY_REVIEW_TOKEN` through a secret manager or a hidden prompt. Keep credentials out of chat, command arguments, recordings, Git and the plugin archive. The following example uses zsh. Check the endpoint matches the identity you authorized. Choose an unused URL slug and keep it the same on every command.

```zsh
export TURNKEY_REVIEW_MCP_URL=https://turnkey.place/mcp
read -rs 'TURNKEY_REVIEW_TOKEN?Reviewer access token: '
echo
export TURNKEY_REVIEW_TOKEN
node .github/scripts/seed-chatgpt-review.mjs --seed-empty-account maple-review
node .github/scripts/seed-chatgpt-review.mjs --verify maple-review
unset TURNKEY_REVIEW_TOKEN TURNKEY_REVIEW_MCP_URL
```

The first command creates one private **Maple House** only if the account has no homes, including archived homes reported by the directory. It checks ownership and confirms the new project has no branches before uploading the synthetic plan. It initializes the study, adds the reading nook, adds the study window and verifies all five read workflows. The second command runs only the read checks. Revoke the setup client’s [grant](project-api.md#disconnect-an-mcp-client) after use.

If setup stops partway through, inspect the dedicated account. Writes are separate operations and the script does not erase or overwrite a previous home. A repeat seed stops when a home exists. For an unavailable slug on an empty account, choose another slug. For an already populated account, use `--verify` and investigate any failed checks before continuing.

## Verify in ChatGPT

Connect the submitted Turnkey plugin using the same reviewer identity. Confirm **Maple House** is the only home, that **main** permits editing and that the rooms on **Entry** are Study (12 m²) and Reading nook (6 m²). The two newest revision notes should be **Add a study window** and **Add a reading nook**, in that order. Rehearse the [eight review cases](chatgpt-plugin.md#walkthrough-and-evidence) in fresh chats. These checks are separate from the local test and the command-line verification.

Keep the account and data available throughout review. The reviewer signs in through Turnkey and grants the plugin its own authorization. The reviewer never needs the setup token.
