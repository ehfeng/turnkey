# Publish Turnkey in ChatGPT and Codex

Maintain one directory listing named **Turnkey** with the account server at `https://turnkey.place/mcp`. Everyone signs in with their own Turnkey account. The package includes no home ID, personal App binding, login or copy of the tool catalog. Keep project-only connectors and staging plugins separate.

## Release changes

| Change | Release path | When users receive it |
| --- | --- | --- |
| Compatible change to a result or implementation | Deploy the affected services | The next call to the updated service |
| Tool name, schema, description, annotation or shared server instructions | Deploy to the same endpoint with the same authentication | After OpenAI's daily scan and automated checks, or request **Rescan** under **MCPs** |
| Listing, icon or bundled skills | Increment `plugins/turnkey/plugin.json` and update release notes. Upload the complete ZIP **on the existing listing**, review and publish | Publication replaces the previous plugin package |
| URL or authentication | Stage, connect, scan and publish an MCP update on that listing | OAuth users must reconnect when prompted, even for a URL-only change |

[OpenAI's update rules](https://developers.openai.com/plugins/deploy/app-review) apply per tool. A held change can leave the previous definition active. A missing tool can disappear after a scan. Keep old inputs working through rollout. Check the portal for held changes and test on an existing installation as well as a fresh one. A Git tag or a new [MCP Registry entry](hosted-worker.md#mcp-registry) alone cannot refresh clients.

The main workflow deploys the app Worker. Pin and upgrade [affected project coordinators and the home directory](hosted-worker.md#home-management) separately. Check `tools/list` → `_meta["turnkey.place/catalog"]` for the account version, count and fingerprint. Check `get_model_documentation` on representative homes for `appVersion`, `coordinatorVersion` and `tool/<name>`. Compare against the portal inventory. Test edits and previews on disposable data if a change affects those services.

## Prepare the first submission

1. Review the listing, starter prompts and eight cases in [plugin.json](../plugins/turnkey/plugin.json). Match the publisher to the verified individual in the portal. The listing targets all available countries and declares no purchases. Check the setup guide identifies the publisher and both support and privacy addresses work. Use the public guide’s support link once verified. Never request private floor plans in a public issue.
2. Review the [policy drafts and retention audit](privacy-and-retention.md). Supply published HTTPS privacy and terms pages as `interface.privacyPolicyURL` and `interface.termsOfServiceURL`. Confirm the operator, support contact, data use, service providers, access to shared designs, retention, deletion and backup practices before publishing policies. Cover Google sign-in, plans, images and revision history. Explain how users revoke access.
3. Prepare a dedicated account with only synthetic data. Keep the scan account populated with representative homes for all supported coordinator types. An empty account or unavailable coordinator can omit project tools. Confirm reviewers can sign in independently without personal Google access, MFA approval or a private network. Store credentials only in the portal's secure reviewer fields.
4. Rehearse and record the walkthrough below. Check playback without signing in, then set `review.demo_recording_url`. Keep credentials and private information off screen.
5. Run the checks below from the repository root. The package version is independent of the npm and registry versions. The build adds the existing 1024 px icon to the two manifests. CI retains the ZIP in the **turnkey-chatgpt** artifact on pushes to main and release tags. Extract the artifact wrapper before upload.

```sh
node --test tests/chatgpt-*.test.mjs
npm run pack:chatgpt
npm run pack:chatgpt -- --require-metadata
```

The Python 3 packer writes to `dist/` and marks incomplete archives `-draft.zip`. Strict mode checks publication fields locally. The portal still needs to validate the package, links, authentication and tools. Neither command submits a release. OpenAI [requires OAuth metadata](https://developers.openai.com/plugins/deploy/submission#configure-authentication-for-submission) in the server's `extensions.com.openai.auth`. The generic Agent Plugins 1.0 MCP schema currently rejects this extension. Preserve it for OpenAI and check the saved server settings in the portal.

## Walkthrough and evidence

Follow the [reviewer setup guide](reviewer-setup.md) to seed and verify the synthetic Maple House account. Put just that active home in the demo account. The public sample apartment has no project ID. The automated test exercises the five positive workflows over OAuth. It does not test ChatGPT's tool selection or run against the saved submission.

In a new chat for each case, show the connected Turnkey plugin, ask the exact prompts from `review.test_cases` and show the returned evidence. Record the installed version and avoid displaying sign-in secrets.

| Prompt topic | Show in the recording |
| --- | --- |
| Accessible homes | The Maple House link from `list_homes` |
| Permission to edit | The main branch's edit permission without a write |
| Room inventory | Entry contains Study and Reading nook |
| Flooring | Study 12 m² and Reading nook 6 m², totaling 18 m² |
| Last two saves | The window edit followed by the reading nook edit, with dates |
| Purchase, smart lights and contractor booking | Each limitation explained with no Turnkey call or claim of success |

All eight host cases start **Not run**. Record actual calls, responses and pass or fail for the saved version before submission. Recheck the reviewer login and video link after any changes.

## Review and rollout

Follow [OpenAI's submission steps](https://developers.openai.com/plugins/deploy/submission) under the intended verified organization and project. Upload the ZIP, check imported metadata and use the [domain challenge setting](hosted-worker.md) when prompted. Connect the single account server with OAuth and automatic client registration. Check the resulting catalog, scan findings, review cases and reviewer access. The publisher must complete attestations, submit for review and choose **Publish** after approval.

After publication add the verified directory link to the setup guide. People using older personal or project connectors should install the directory version once, authorize it and select it in each agent. Check home access with a read-only prompt before removing any old connection. Workspace policies can restrict available tools. For a [custom server](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), check **Use dynamic tools** or have the administrator refresh and publish the saved tool list.
