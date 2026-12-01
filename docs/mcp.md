# PVWatts Studio MCP server

PVWatts Studio serves a [Model Context Protocol](https://modelcontextprotocol.io) endpoint, so Claude and other AI agents can run PVWatts v8 estimates, compare panel orientations, and read the solar news feed without anyone filling in the web form.

| | |
| --- | --- |
| **Server URL** | `https://jch-pvwatts-studio.pages.dev/mcp` |
| **Transport** | Streamable HTTP (stateless JSON-RPC over `POST`; no SSE stream) |
| **Protocol versions** | `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` |
| **Auth** | None, OAuth sign-in with your NREL key, or your NREL key as a bearer header |

Contents:

- [Tools](#tools)
- [Your NREL API key](#your-nrel-api-key)
- [Connect from Claude (claude.ai, Desktop, mobile)](#connect-from-claude-claudeai-desktop-mobile)
- [Connect from Claude Code](#connect-from-claude-code)
- [Connect from other MCP clients](#connect-from-other-mcp-clients)
- [Call it directly](#call-it-directly)
- [How authentication works](#how-authentication-works)
- [Deploying your own copy](#deploying-your-own-copy)
- [Troubleshooting](#troubleshooting)

## Tools

| Tool | What it does | Needs your key? |
| --- | --- | --- |
| `estimate_production` | One PVWatts v8 simulation: annual and monthly AC/DC energy, solar resource, capacity factor, kWh/kW, and the weather station. Takes `latitude`/`longitude` or a `location` string, plus any of `system_capacity_kw`, `tilt`, `azimuth`, `array_type`, `module_type`, `losses`, `dc_ac_ratio`, `inverter_efficiency`, `ground_coverage_ratio`, `albedo`, `bifaciality`, `monthly_irradiance_losses`, `dataset`. | Only for a place name. Latitude/longitude works on the shared `DEMO_KEY` |
| `search_location` | Geocodes a place, address, or postal code into up to five latitude/longitude candidates. | Yes |
| `compare_orientations` | Runs up to 12 candidate tilt/azimuth pairs (one PVWatts request each) and ranks them by annual energy. | Yes |
| `summarize_news` | Latest headlines from the aggregated Solar News feed, newest first, filterable by `category`, `source`, `query`, `since_days`, and `limit`. The excerpts are the publishers' own, not generated summaries. | No |

Every input except the location is optional and defaults to the web app's values. Azimuth is degrees clockwise from true north (180 = south).

Some things are not exposed:

- The web app's optimal-orientation search needs more CPU than a Worker invocation allows. Ask the agent to propose candidates to `compare_orientations` instead.
- The 77-combination parametric grid runs only in the browser.

Example prompts once it is connected:

- *"Estimate annual production for an 8 kW system in Renton, WA at 30° tilt facing south."*
- *"Compare south, south-west, and west at 20° and 35° tilt for 47.49, -122.21, and tell me how much each loses against the best."*
- *"What's happened in solar policy news this week?"*

## Your NREL API key

PVWatts is a free NREL (National Laboratory of the Rockies) service. Get a key at <https://developer.nlr.gov/signup/>; it arrives by email in a minute or so. A key allows 1,000 requests an hour.

Without a key you can still use `summarize_news` and latitude/longitude estimates, which run on the shared `DEMO_KEY`. That key has a very low rate limit, so expect occasional HTTP 429 errors.

## Connect from Claude (claude.ai, Desktop, mobile)

Hosted Claude can't send custom headers to a connector, so it uses the server's OAuth sign-in. You type your NREL key into a PVWatts Studio page, and Claude receives a token with the key sealed inside it.

### Pro, Max, and Free plans

1. Open **Customize > Connectors** (<https://claude.ai/customize/connectors>). Select **Add**, then **Add custom connector**.
2. Name it `PVWatts Studio`, enter `https://jch-pvwatts-studio.pages.dev/mcp`, and click **Continue**.
3. Under **Authentication**, choose a sign-in option:
   - **Sign in when needed** (recommended). News and coordinate estimates work immediately. The first time you ask for something that needs a key, Claude asks you to sign in.
   - **Sign in now**: you enter your key once, right away.
   - **No sign-in**: keyless tools only.
4. Leave the OAuth client on the default (**Use Claude's published identity**). **Register automatically** also works. Click **Add**.
5. If the connector shows **Connect**, click it. A PVWatts Studio page opens: paste your NREL key and click **Connect**. You are sent back to Claude.

### Team and Enterprise plans

An owner adds it once for the organization:

1. Go to **Organization settings > Connectors** (<https://claude.ai/admin-settings/connectors>).
2. Select **Add**, then **Custom**. Choose **Web** if asked for a type.
3. Enter the name and URL, and choose authentication as above.

Each member then connects with their own key from **Customize > Connectors**. They find the connector marked custom, click **Connect**, and paste their key. Keys are never shared between members.

### Using it in a chat

Click **+** in the message box, open **Connectors**, and turn on **PVWatts Studio** for that conversation. Connectors you add on claude.ai use the same account in Claude Desktop and the mobile apps.

Authentication settings can't be edited after the connector is added. To change them, remove the connector and add it again. To switch to a different NREL key, disconnect and connect again.

## Connect from Claude Code

Use OAuth:

```bash
claude mcp add --transport http pvwatts https://jch-pvwatts-studio.pages.dev/mcp
```

Then run `/mcp` in Claude Code, select `pvwatts`, and choose **Authenticate**. Your browser opens the same key page.

Or send the key as a header, which skips the browser step and suits scripts and CI:

```bash
claude mcp add --transport http pvwatts https://jch-pvwatts-studio.pages.dev/mcp \
  --header "Authorization: Bearer $NREL_API_KEY"
```

Add `--scope project` to write the entry to `.mcp.json` so your whole team gets it. Each person then supplies their own key.

## Connect from other MCP clients

Any client that speaks Streamable HTTP can connect. If the client supports MCP OAuth, give it only the URL and it handles sign-in. Otherwise, send the key as `Authorization: Bearer <key>` or `X-PVWatts-Api-Key: <key>`.

**Generic `mcpServers` JSON** (Claude Desktop developer config, Windsurf, Cline, and most others):

```json
{
  "mcpServers": {
    "pvwatts": {
      "type": "http",
      "url": "https://jch-pvwatts-studio.pages.dev/mcp",
      "headers": { "Authorization": "Bearer YOUR_NREL_API_KEY" }
    }
  }
}
```

Leave out `headers` for clients that do OAuth, or to run keyless.

**VS Code / GitHub Copilot** (`.vscode/mcp.json`), which prompts for the key once and stores it securely:

```json
{
  "inputs": [
    { "id": "nrel-key", "type": "promptString", "description": "NREL API key", "password": true }
  ],
  "servers": {
    "pvwatts": {
      "type": "http",
      "url": "https://jch-pvwatts-studio.pages.dev/mcp",
      "headers": { "Authorization": "Bearer ${input:nrel-key}" }
    }
  }
}
```

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "pvwatts": {
      "url": "https://jch-pvwatts-studio.pages.dev/mcp",
      "headers": { "Authorization": "Bearer YOUR_NREL_API_KEY" }
    }
  }
}
```

**Clients that only support stdio servers** can bridge with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```json
{
  "mcpServers": {
    "pvwatts": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://jch-pvwatts-studio.pages.dev/mcp", "--header", "Authorization: Bearer ${NREL_API_KEY}"],
      "env": { "NREL_API_KEY": "YOUR_NREL_API_KEY" }
    }
  }
}
```

**Try it interactively** with the MCP Inspector. Choose *Streamable HTTP* and paste the URL:

```bash
npx @modelcontextprotocol/inspector
```

### Agent SDKs

The Claude API's MCP connector, the Claude Agent SDK, and other SDKs take the same URL. Pass the NREL key as the server's authorization token, for example `authorization_token` in the Messages API `mcp_servers` entry. With the Python Agent SDK:

```python
import os
from claude_agent_sdk import ClaudeAgentOptions

options = ClaudeAgentOptions(
    mcp_servers={
        "pvwatts": {
            "type": "http",
            "url": "https://jch-pvwatts-studio.pages.dev/mcp",
            "headers": {"Authorization": f"Bearer {os.environ['NREL_API_KEY']}"},
        }
    },
)
```

## Call it directly

The endpoint is plain JSON-RPC, so `curl` works:

```bash
curl -s https://jch-pvwatts-studio.pages.dev/mcp \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $NREL_API_KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"estimate_production","arguments":{"location":"Renton, WA","system_capacity_kw":8,"tilt":30,"azimuth":180}}}'
```

`tools/list` returns every tool's input schema.

## How authentication works

The server holds no user data. Every request carries the key in one of three ways:

| How the request arrives | Key used for PVWatts |
| --- | --- |
| No `Authorization` header | Shared `DEMO_KEY`. Only news and latitude/longitude estimates are allowed |
| `Authorization: Bearer <NREL key>` or `X-PVWatts-Api-Key: <NREL key>` | That key, forwarded as is |
| `Authorization: Bearer pvs.…` (OAuth access token) | The key sealed inside the token |

The OAuth sign-in is a small OAuth 2.1 authorization server in [`mcp/oauth.mjs`](../mcp/oauth.mjs). It has no database:

- The consent page asks for your NREL key and checks it with one PVWatts request.
- The authorization code, access token (1 hour), and refresh token (1 year, rotated on every use) are your key plus metadata, encrypted with AES-256-GCM. The encryption key is derived from the deployment's `MCP_OAUTH_SECRET`. Each token type is bound in as additional data, so a code can't be used as a token or the other way round.
- PKCE (S256) is required. Codes are bound to the client and the redirect URI and expire after 5 minutes.
- Clients register with dynamic client registration (RFC 7591), which returns a sealed client ID, or with a client ID metadata document (an `https` `client_id`). All clients are public (`token_endpoint_auth_method: none`). Loopback redirects match on any port, as RFC 8252 requires.
- Discovery is available at `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414).

The `/mcp` endpoint uses "lazy" sign-in:

- `initialize`, `tools/list`, and keyless calls succeed without a token.
- A `tools/call` that needs a key gets an HTTP 401 with `WWW-Authenticate: Bearer … resource_metadata="…"` before any tool runs, which is what prompts the client to sign in.
- An expired or invalid token gets the same 401, so clients refresh or sign in again.

Some consequences of keeping it stateless:

- **No server-side revocation.** Removing the connector deletes the client's copy of the token. To kill every token everywhere, rotate `MCP_OAUTH_SECRET`. To make one key useless, regenerate it at developer.nlr.gov.
- **Codes are not single-use.** A code can be redeemed more than once within its 5 minutes, but only by someone holding the PKCE verifier, which never leaves the client.
- The key is never logged and never appears in tool results or schemas.

## Deploying your own copy

The endpoint is the Pages Function [`functions/_middleware.mjs`](../functions/_middleware.mjs). [`static/_routes.json`](../static/_routes.json) limits it to `/mcp`, `/oauth/*`, and `/.well-known/*`, so static files never invoke the Function. `wrangler pages deploy static` picks up `functions/` automatically, and the GitHub workflow deploys on every push to `main`.

Header keys and keyless use need no configuration. OAuth sign-in, which Claude on the web, desktop, and mobile requires, needs a secret of at least 32 characters, `MCP_OAUTH_SECRET`, on the Pages project. **The GitHub deploy workflow takes care of it.** Before publishing, it checks for the secret and, if it's missing, stores a random one. It never replaces an existing secret. This needs `CLOUDFLARE_API_TOKEN` to have *Cloudflare Pages: Edit*, the same permission deploying needs. If it can't, the run shows a warning and still deploys.

If you deploy by hand, set it yourself once:

```bash
openssl rand -base64 48 | npx wrangler pages secret put MCP_OAUTH_SECRET --project-name jch-pvwatts-studio
```

Or set it in the Cloudflare dashboard: **Workers & Pages >** your project **> Settings > Variables and Secrets > Add** (type *Secret*, Production environment). Secrets apply from the next deployment, so redeploy afterwards.

Without the secret, the OAuth and discovery routes return 404 and `/mcp` returns tool errors, not 401s. Changing the secret signs every client out; they sign in again on their next request.

For heavy public use, add a Cloudflare rate-limiting rule on `/mcp` and `/oauth/*`.

### Local development

Run the site with a local OAuth secret:

```bash
npx wrangler pages dev static --binding MCP_OAUTH_SECRET=local-dev-secret-at-least-32-characters
```

The server is then at <http://localhost:8788/mcp>. Point the MCP Inspector or `claude mcp add --transport http pvwatts-local http://localhost:8788/mcp` at it.

Run the tests. They stub every upstream call, so they use no quota:

```bash
node --test tests/test_mcp_server.mjs tests/test_mcp_oauth.mjs
```

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Claude says it couldn't connect or sign in, and `/.well-known/oauth-authorization-server` returns `OAuth sign-in is not enabled` | `MCP_OAUTH_SECRET` isn't on the deployment. Check the deploy run for the "Make sure the MCP OAuth secret exists" warning, or set it by hand and redeploy. |
| The sign-in page says "NREL rejected this key" | The key was mistyped or deactivated. Copy it again from the NREL email, or generate a new one. |
| Sign-in fails with "Use Claude's published identity" | Remove the connector and add it again with **Register automatically**. |
| Tools fail with "This needs your own NREL API key" | You connected with **No sign-in**, or your client sent no key. Reconnect with sign-in, or add the bearer header. |
| HTTP 429 or "rate limit" errors | Without a key you share `DEMO_KEY`'s tiny limit. With a key, you've used your 1,000 requests for the hour. |
| Everyone was signed out at once | `MCP_OAUTH_SECRET` changed. Sign in again. |
| Sign-in loops after an installed-app (PWA) visit | Reload the site once, so the updated service worker (which never caches `/oauth/` pages) takes over. |
