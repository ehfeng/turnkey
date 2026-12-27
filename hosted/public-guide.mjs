import {supportSection} from './public-policies.mjs';

export function guideContent(origin, policies) {
  const endpoint = new URL(origin).origin.replaceAll('&', '&amp;') + '/mcp';
  const support = supportSection(policies);
  return `<article class="guide">
  <p class="guide-label">MCP guide</p>
  <h1>Connect your AI assistant</h1>
  <p class="guide-intro">Ask ChatGPT or Claude to check a floor plan, try a furniture layout or compare two versions of your home in 3D. Turnkey uses the Model Context Protocol (MCP) to connect your assistant to your designs.</p>
  <div class="guide-layout">
    <nav aria-label="On this page">
      <p class="guide-label">On this page</p>
      <a href="#connect">Add the MCP server</a>
      <a href="#access">Review access</a>
      <a href="#check">Test the connection</a>
      <a href="#layouts">Try a layout</a>
      <a href="#reference">Agent reference</a>
      ${support ? '<a href="#support">Support</a>' : ''}
    </nav>
    <div>
      <section id="connect">
        <h2>Add the MCP server</h2>
        <p>Use this server address when you add Turnkey. Your plan or workspace may require an administrator to add the connection.</p>
        <div class="guide-server">
          <code id="mcp-url">${endpoint}</code>
          <button type="button" data-copy="mcp-url">Copy URL</button>
        </div>
        <h3 id="chatgpt">ChatGPT</h3>
        <p>Search <a href="https://chatgpt.com/plugins">Plugins</a> for <strong>Turnkey</strong>. If the listing for this server is available, install it and sign in. Select it in each agent that uses Turnkey. A custom connection stays separate.</p>
        <p>If you can’t find the listing, open Plugins on the web and choose <strong>+ → Add custom MCP server</strong>. Name it Turnkey, paste the URL and select OAuth. Use automatic registration if prompted. Review the warning and choose <strong>Create as a plugin</strong>. Install it, then type <strong>@Turnkey</strong> in a new chat.</p>
        <h3 id="claude">Claude</h3>
        <p>In <a href="https://claude.ai/customize/connectors">Connectors</a>, choose <strong>+ Add → Add custom connector</strong>. Paste the URL and continue. Confirm the name Turnkey, choose <strong>OAuth</strong> and <strong>Automatic registration (DCR)</strong>, then add the connector. Select <strong>Connect</strong> and enable Turnkey in your chat.</p>
        <h3 id="codex">Codex</h3>
        <p>If Turnkey is available in your Codex workspace, open <strong>Sources → Use plugins</strong> in a supported task and select the <a href="https://help.openai.com/en/articles/20001256-plugins-in-chatgpt">installed plugin</a>. This server doesn’t support direct OAuth sign-in from the Codex CLI.</p>
      </section>
      <section id="access">
        <h2>Review access</h2>
        <p>When prompted, sign in with the Google account you use for <a href="/">Turnkey</a>. Check the assistant’s name and the access it requests. Approval covers <strong>all your current and future homes</strong> for up to 90 days.</p>
        <p>Read access lets the assistant list homes and inspect designs and history. Write access also lets it edit and save revisions where you have permission and create new homes where enabled. Choose <strong>Allow access</strong> only if you agree to the requested permissions. Otherwise, choose <strong>Cancel</strong>.</p>
        <p>Reconnect your account to approve home management. Your assistant can then rename, archive or restore homes you own. To permanently delete a managed home, review the home name and URL and confirm on the signed-in Turnkey page. Deletion removes the design and its history for everyone.</p>
      </section>
      <section id="check">
        <h2>Test the connection</h2>
        <p>Start with a read-only question.</p>
        <div class="guide-prompt">
          <blockquote id="first-prompt">Which homes can I access in Turnkey? Show me their names and links. Don’t make any changes.</blockquote>
          <button type="button" data-copy="first-prompt">Copy prompt</button>
        </div>
        <p>Your assistant should call <code>list_homes</code>. An empty list can mean you have no homes yet. If one is missing, check your Google account and invitation.</p>
      </section>
      <section id="layouts">
        <h2>Try a layout</h2>
        <p>Give your assistant a floor plan or measurements. Try asking “Build a 3D model from this plan. Flag any missing dimensions, save it in a new Turnkey project and show me a preview.” Saving needs write access.</p>
        <p>For a furnished model, replace “Maple House” with your home’s name or link.</p>
        <h3>Check the fit</h3>
        <div class="guide-prompt">
          <blockquote id="fit-prompt">In Maple House, would a 90-inch sofa fit beside the living room door? Show the usable wall length, check the door swing and flag any missing measurements. Leave the design unchanged.</blockquote>
          <button type="button" data-copy="fit-prompt">Copy prompt</button>
        </div>
        <h3>Save a second option</h3>
        <p>This step needs write access. You can compare the saved layouts in <strong>Versions</strong> before deciding which to keep.</p>
        <div class="guide-prompt">
          <blockquote id="branch-prompt">In Maple House, create a separate branch from the current design. Move the living room sofa to face the window on that branch. Compare the walking space in both layouts and show me the preview. Wait for my approval before merging.</blockquote>
          <button type="button" data-copy="branch-prompt">Copy prompt</button>
        </div>
      </section>
      <section id="reference">
        <h2>Agent reference</h2>
        <p>The account endpoint uses stateless Streamable HTTP and OAuth. Turnkey accepts the ChatGPT and Claude connector callbacks. Read operations require <code>turnkey:read</code>. Edits also require <code>turnkey:write</code> and permission for that home.</p>
        <ol>
          <li>Discover tools with <code>tools/list</code>. Call <code>list_homes</code> with no arguments. Match the home by name or URL and ask the user if several match.</li>
          <li>When the user asks for a separate home and <code>create_home</code> is available, supply a name, a URL slug and a fresh <code>requestId</code>. If the home’s region is known and the tool offers <code>region</code>, use the matching code to request a nearby database. Otherwise, omit it. Turnkey uses the creator’s saved sign-in region or defaults to Western North America. A street address is unnecessary. Reuse the same ID and fields for retries. For an empty home, read the <code>setup</code> topic. Author the floor plan and 3D geometry, check the proposed state with <code>evaluate_project_edits</code>, then save it with <code>initialize_project</code> and share <code>viewerUrl</code>. Use <code>render_room</code> for a preview.</li>
          <li>Use <code>list_homes</code> with <code>includeArchived</code> to check ownership and find archived homes. Owners can use <code>update_home</code>, <code>archive_home</code> and <code>restore_home</code>. For permanent deletion, call <code>prepare_delete_home</code>, show the warning and <code>approvalUrl</code>, and wait for the owner to approve in Turnkey before calling <code>delete_home</code>.</li>
          <li>Pass the returned <code>projectId</code> to <code>get_model_documentation</code> and every project tool. Capabilities vary by home.</li>
          <li>Use <code>list_branches</code> and <code>get_project_revision</code> to read the exact design. For a new option, call <code>create_branch</code> with that revision as <code>fromRevisionId</code>.</li>
          <li>On native models, use <code>query_geometry</code> for wall spans, relationships or furniture gaps. Read the <code>spatial</code> topic for clearance rules. Check proposed edits before saving.</li>
          <li>Supply the branch and <code>baseRevisionId</code> for typed edits. Use a fresh <code>operationId</code> for each change and reuse it for identical retries. Review the saved revision before merging.</li>
        </ol>
        <a href="https://github.com/ehfeng/turnkey/blob/main/docs/project-api.md#connect-a-chat-client">Full MCP and project API reference</a>
      </section>
      ${support}
    </div>
  </div>
</article>`;
}
