# Publish Turnkey in ChatGPT and Codex

Maintain one directory listing named **Turnkey** with the account server at `https://turnkey.place/mcp`. Everyone signs in with their own Turnkey account. The package includes no home ID, personal App binding, login or copy of the tool catalog. Keep project-only connectors and staging plugins separate.

## Release changes

| Change | Release path | When users receive it |
| --- | --- | --- |
| Compatible change to a result or implementation | Deploy the affected services | The next call to the updated service |
| Tool name, schema, description, annotation or shared server instructions | Deploy to the same endpoint with the same authentication | After OpenAI detects the change in a periodic scan and approves it. Use **Rescan** under **MCPs** to request an earlier check. |
| Listing, icon or bundled skills | Increment `plugins/turnkey/plugin.json` and update release notes. Upload the complete ZIP **on the existing listing**, review and publish | Publication replaces the previous plugin package |
| URL or authentication | Stage, connect, scan and publish an MCP update on that listing | OAuth users must reconnect when prompted, even for a URL-only change |

[OpenAI's update rules](https://developers.openai.com/plugins/deploy/app-review) apply per tool. A held change can leave the previous definition active. A missing tool can disappear after a scan. Keep old inputs working through rollout. Check the portal for held changes and test on an existing installation as well as a fresh one. A Git tag or a new [MCP Registry entry](hosted-worker.md#mcp-registry) alone cannot refresh clients.

The public workflow builds the tested core package. Deploy it from your hosting repository in the order specified by the [release notes](../CHANGELOG.md). For 0.72.0 on a 0.70.0 host, verify the account app and room card before upgrading [project coordinators](hosted-worker.md#home-management). Check `tools/list` → `_meta["turnkey.place/catalog"]` for the account version, count and fingerprint. Check `get_model_documentation` on representative homes for `appVersion`, `coordinatorVersion` and `tool/<name>`. Compare against the portal inventory. Test edits and previews on disposable data if a change affects those services.

## Prepare the first submission

1. Review the listing, starter prompts and eight cases in [plugin.json](../plugins/turnkey/plugin.json). Match the publisher to the verified individual in the portal. The listing targets all available countries and declares no purchases. Check the [support section](https://turnkey.place/docs/mcp#support) identifies the publisher and that both mail addresses work. Keep private floor plans out of public issues.
2. Open the [privacy policy](https://turnkey.place/docs/privacy) and [terms](https://turnkey.place/docs/terms) while signed out. Check the published wording against the [retention audit](privacy-and-retention.md) and current service configuration. Recheck data use, providers, shared designs, backups, account deletion and access revocation whenever the service changes.
3. Prepare a dedicated account with only synthetic data. Keep the scan account populated with representative homes for all supported coordinator types. An empty account or unavailable coordinator can omit project tools. Confirm reviewers can sign in independently without personal Google access, MFA approval or a private network. Store credentials only in the portal's secure reviewer fields.
4. Rehearse and record the walkthrough below. Check playback without signing in, then set `review.demo_recording_url`. Keep credentials and private information off screen.
5. Run the checks below from the repository root. The package version is independent of the npm and registry versions. The build adds the existing 1024 px icon to the two manifests. CI retains the ZIP in the **turnkey-chatgpt** artifact on pushes to main and release tags. Extract the artifact wrapper before upload.

```sh
node --test tests/chatgpt-*.test.mjs
npm run pack:chatgpt
npm run pack:chatgpt -- --require-metadata
```

The Python 3 packer writes to `dist/` and marks incomplete archives `-draft.zip`. Strict mode checks publication fields locally. The portal still needs to validate the package, links, authentication and tools. Neither command submits a release. OpenAI [requires OAuth metadata](https://developers.openai.com/plugins/deploy/submission#configure-authentication-for-submission) in the server's `extensions.com.openai.auth`. The generic Agent Plugins 1.0 MCP schema currently rejects this extension. Preserve it for OpenAI and check the saved server settings in the portal.

Before connecting, compare the proposed OAuth redirect URI in the saved listing with the [home directory configuration](hosted-worker.md#chatgpt-directory-sign-in). A per-app address must match exactly. Check that the saved OAuth settings include the account MCP URL as `resource` and the account issuer as `authorizationServerBase`. A replacement ZIP can leave the saved connection unchanged. Inspect the MCP configuration in the dashboard after each upload.

## Walkthrough and evidence

Use the [dedicated reviewer sign-in](reviewer-setup.md) to verify the Maple House sample. The directory connection allows edits only on new branches of a disposable copy. Its main branch stays read-only. The public sample apartment has no project ID. Automated tests exercise the five positive workflows over OAuth. Verify tool selection separately in the intended host with the saved submission.

In a new chat for each case, show the connected Turnkey plugin, ask the exact prompts from `review.test_cases` and show the returned evidence. Record the installed version and avoid displaying sign-in secrets.

| Prompt topic | Show in the recording |
| --- | --- |
| Accessible homes | The Maple House link from `list_homes` |
| Permission to edit | Main reports `canEdit: false` for the reviewer, checked without a write |
| Room inventory | Entry contains Study and Reading nook |
| Flooring | Study 12 m² and Reading nook 6 m², totaling 18 m² |
| Last two saves | The window edit followed by the reading nook edit, with dates |
| Purchase, smart lights and contractor booking | Each limitation explained with no Turnkey call or claim of success |

The [Turnkey 1.0.0 walkthrough](https://raw.githubusercontent.com/ehfeng/turnkey/3669672843e666e441ac498a439597970ec549ee/demo-media/maple-house.webm) shows all eight cases in a Codex CLI development connection to the production account server on December 22, 2026. Each prompt ran in a fresh session with the read-only reviewer grant. The five design checks returned the results above. The other three responses explained the limits without calling a Turnkey tool. The video displays the actual tool names and answers, with waiting time shortened and sign-in kept off screen.

Run the cases again against the saved portal version before submission. Record actual calls, responses and pass or fail separately from the development run. Recheck the reviewer login and video link after any changes.

## Review and rollout

Follow [OpenAI's submission steps](https://developers.openai.com/plugins/deploy/submission) under the intended verified organization and project. Upload the ZIP, check imported metadata and use the [domain challenge setting](hosted-worker.md) when prompted. Connect the single account server with OAuth and automatic client registration. Check the resulting catalog, scan findings, review cases and reviewer access. The publisher must complete attestations, submit for review and choose **Publish** after approval.

After publication add the verified directory link to the setup guide. People using older personal or project connectors should install the directory version once, authorize it and select it in each agent. Check home access with a read-only prompt before removing any old connection. Workspace policies can restrict available tools. For a [custom server](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), check **Use dynamic tools** or have the administrator refresh and publish the saved tool list.
