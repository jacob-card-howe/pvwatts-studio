// Cloudflare Pages Function for the MCP endpoint (/mcp) and its OAuth sign-in
// (/oauth/*, /.well-known/oauth-*). The logic lives in mcp/ so Node can test it
// without the Workers runtime. static/_routes.json limits invocations to those
// paths; anything else that reaches here falls through to the static site.
import { route } from '../mcp/server.mjs';

export const onRequest = async ({ request, env, next }) => (await route(request, env)) ?? next();
