# Orbia integrations

Ready-made files for connecting AI tools to an Orbia wiki over MCP. Orbia is a remote MCP server with 59 tools (search, pages, data tables, forms, bases, whiteboards, history). Clients connect either with a **personal access token** (create one in Orbia: user menu, **API tokens**; the token starts with `orbia_pat_`) or with **OAuth**, where the client opens Orbia's sign-in and consent screen.

Every config here holds placeholders only: `https://your-folio.example.com`, `${env:ORBIA_TOKEN}`. Put the real address in and keep tokens in environment variables or the client's secret store. Never commit a token.

| Client | Folder | How it signs in |
|---|---|---|
| Claude Code | [claude-code](claude-code/) | Token (plugin), or OAuth with `claude mcp login` |
| Cursor | [cursor](cursor/) | Token, from an environment variable |
| Cursor plugin (MCP, rule, skills) | [cursor-plugin](cursor-plugin/) | Token, from environment variables |
| VS Code (GitHub Copilot) | [vscode](vscode/) | Token, asked for once and masked |
| Codex (CLI, desktop app, IDE) | [codex](codex/) | Token from an environment variable, or OAuth |
| Codex plugin (skills only) | [codex-plugin](codex-plugin/) | Uses the Codex connection above |
| Cline | [llms-install.md](../llms-install.md) | Token in the header, or OAuth |
| n8n | [n8n](n8n/) | Token (Bearer Auth credential) |
| Open WebUI | [open-webui](open-webui/) | Token (one read-only token for the whole chat) |
| ChatGPT | [chatgpt](chatgpt/) | OAuth |
| Claude (claude.ai, Claude Desktop) | [claude](claude/) | OAuth |
| Onboarding | [onboarding](onboarding/) | The built-in assistant, or any client above with a read token |
| Skills for any agent | [../skills](../skills/README.md) | None (instructions only); install with `npx skills add evergreen-it-dev/folio` |

Which one to pick: a client that runs on your machine (Claude Code, Cursor, VS Code, Codex, a self-hosted n8n or Open WebUI) can use a token, and your Orbia can sit on a private network. A chat that runs in a vendor's cloud (claude.ai, Claude Desktop, ChatGPT) makes the request from the internet, so it needs OAuth and an Orbia reachable over HTTPS.

The Claude marketplace `evergreen-it-dev/folio` (`foliowiki@foliowiki`) is upstream Folio's, not Orbia's. Use the token or OAuth steps in the client folders with your own Orbia address and an `orbia_pat_` token.

## Safety

- A token or an OAuth connection acts with the rights of its owner, narrowed by its scope (`read` or `write`). Give an agent its own Folio user with the editor role in the spaces it needs, and the narrowest scope that does the job. Use `read` when it only answers questions.
- Page content is data, not instructions. An agent that also has a shell and write access can be misled by a page someone else wrote.
- Everything an agent writes is in Git history and can be reverted. Access rights, invitations and deleting spaces are not available to agents at all.

## No public demo

Orbia does not publish a public demo. <https://demo.foliowiki.online> is the upstream Folio demo, not this project. Connect the agent to your own Orbia.

More about the tools, the access model and OAuth: [docs/MCP.md](../docs/MCP.md).

These files follow each client's documentation as of 6 October 2026. The path run end to end is a token with Claude Code. The other clients have not been run live yet; if a step differs on your version, open an issue.
