# ontrack-mcp

MCP server for OnTrack ([Doubtfire](https://github.com/doubtfire-lms)): units, tasks, task sheets and tutor chats for your AI agent. It runs on your own Cloudflare account and works with Claude on the web, ChatGPT and other clients that take a URL. There is no local stdio server.

This package runs `ontrack mcp` from the [ontrack CLI](https://github.com/bunizao/ontrack-cli).

## Set up

```bash
npm install -g okta-auth-cli
okta-auth setup
npx wrangler login
npx ontrack-mcp deploy
```

Set `ONTRACK_BASE_URL` to your institution's OnTrack site first. `deploy` prints a URL and a pairing code: add the URL as a custom connector in your client, and type the code when it asks.

`npx ontrack-mcp pair` prints a new code. `npx ontrack-mcp status` shows when the session renews.

- [Remote MCP guide](https://github.com/bunizao/ontrack-cli#remote-mcp)
- [Source and issues](https://github.com/bunizao/ontrack-cli)
