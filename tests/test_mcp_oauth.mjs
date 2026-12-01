// Checks for the MCP endpoint's OAuth sign-in. Run with:
//   node --test tests/test_mcp_oauth.mjs
// PVWatts and client metadata fetches are stubbed, so this uses no API quota.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { route, callNeedsKey } from '../mcp/server.mjs';
import { seal } from '../mcp/oauth.mjs';

const require = createRequire(import.meta.url);
const { PVWattsClient } = require('../static/pvwatts_client.js');

const ORIGIN = 'https://pv.example.test';
const ENV = { MCP_OAUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long' };
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const NREL_KEY = 'MyRealNrelKey1234567890';
const T0 = Date.parse('2026-12-01T00:00:00Z');

const OUTPUTS = {
  ac_annual: 5200, solrad_annual: 4.1, capacity_factor: 14.8,
  ac_monthly: Array(12).fill(400), dc_monthly: Array(12).fill(420), solrad_monthly: Array(12).fill(4.1), poa_monthly: Array(12).fill(120)
};

function harness({ rejectKeys = [], metadata = {} } = {}) {
  const calls = [];
  let clock = T0;
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (metadata[url]) return new Response(JSON.stringify(metadata[url]), { status: 200 });
    if (parsed.hostname.includes('nlr.gov')) {
      if (rejectKeys.includes(parsed.searchParams.get('api_key'))) return new Response('{"error":{"code":"API_KEY_INVALID"}}', { status: 403 });
      return new Response(JSON.stringify({ outputs: OUTPUTS, station_info: { city: 'DENVER' }, version: '8.3.0' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const deps = { fetchImpl, now: () => clock, client: new PVWattsClient({ fetchImpl }) };
  const send = (path, init = {}, env = ENV) => route(new Request(`${ORIGIN}${path}`, init), env, deps);
  return { calls, deps, send, advance: ms => { clock += ms; } };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

const form = fields => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString()
});

async function registerClient(h, redirectUris = [CLAUDE_CALLBACK]) {
  const response = await h.send('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: redirectUris, token_endpoint_auth_method: 'none' })
  });
  assert.equal(response.status, 201);
  return (await response.json()).client_id;
}

/** Walk the whole sign-in and return the token response. */
async function signIn(h, { clientId, redirectUri = CLAUDE_CALLBACK, key = NREL_KEY } = {}) {
  clientId ??= await registerClient(h);
  const { verifier, challenge } = pkce();
  const params = {
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'xyz', scope: 'pvwatts', resource: `${ORIGIN}/mcp`
  };
  const pageResponse = await h.send(`/oauth/authorize?${new URLSearchParams(params)}`);
  assert.equal(pageResponse.status, 200);
  const approved = await h.send('/oauth/authorize', form({ ...params, api_key: key, decision: 'allow' }));
  assert.equal(approved.status, 302);
  const location = new URL(approved.headers.get('Location'));
  assert.equal(location.searchParams.get('state'), 'xyz');
  assert.equal(location.searchParams.get('iss'), ORIGIN);
  const code = location.searchParams.get('code');
  const tokenResponse = await h.send('/oauth/token', form({
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: `${ORIGIN}/mcp`
  }));
  assert.equal(tokenResponse.status, 200);
  return { clientId, code, verifier, tokens: await tokenResponse.json() };
}

function mcp(h, body, headers = {}) {
  return h.send('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

const estimateByName = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'estimate_production', arguments: { location: 'Denver' } } };
const estimateByCoordinates = { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'estimate_production', arguments: { latitude: 39.7, longitude: -105 } } };

test('without MCP_OAUTH_SECRET the OAuth routes are 404 and /mcp keeps its tool error', async () => {
  const h = harness();
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/oauth/authorize']) {
    assert.equal((await h.send(path, {}, {})).status, 404, path);
  }
  const short = await h.send('/.well-known/oauth-authorization-server', {}, { MCP_OAUTH_SECRET: 'too-short' });
  assert.equal(short.status, 404);
  const response = await h.send('/mcp', { method: 'POST', body: JSON.stringify(estimateByName) }, {});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.isError, true);
});

test('route() leaves static paths to the site', async () => {
  const h = harness();
  assert.equal(await h.send('/index.html'), null);
  assert.equal(await h.send('/.well-known/security.txt'), null);
});

test('discovery documents describe the resource and the authorization server', async () => {
  const h = harness();
  const prm = await (await h.send('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  assert.deepEqual(await (await h.send('/.well-known/oauth-protected-resource')).json(), prm);
  const asm = await (await h.send('/.well-known/oauth-authorization-server')).json();
  assert.equal(asm.issuer, ORIGIN);
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(asm.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(asm.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.equal(asm.client_id_metadata_document_supported, true);
});

test('keyless use still works, and a call that needs a key gets a 401 that starts sign-in', async () => {
  const h = harness();
  const init = await mcp(h, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(init.status, 200);
  const list = await mcp(h, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.status, 200);
  const byCoordinates = await mcp(h, estimateByCoordinates);
  assert.equal(byCoordinates.status, 200);
  assert.equal((await byCoordinates.json()).result.isError, undefined);

  const before = h.calls.length;
  const gated = await mcp(h, estimateByName);
  assert.equal(gated.status, 401);
  const challenge = gated.headers.get('WWW-Authenticate');
  assert.match(challenge, /^Bearer error="invalid_token"/);
  assert.match(challenge, new RegExp(`resource_metadata="${ORIGIN}/\\.well-known/oauth-protected-resource/mcp"`));
  assert.equal(h.calls.length, before, 'no upstream request before sign-in');
  assert.equal((await mcp(h, [estimateByCoordinates, estimateByName])).status, 401);
});

test('callNeedsKey matches the tools that refuse to run on DEMO_KEY', () => {
  const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
  assert.equal(callNeedsKey(call('search_location', { query: 'x' })), true);
  assert.equal(callNeedsKey(call('compare_orientations', {})), true);
  assert.equal(callNeedsKey(call('estimate_production', { location: 'Denver' })), true);
  assert.equal(callNeedsKey(call('estimate_production', { location: 'Denver', latitude: 1, longitude: 2 })), false);
  assert.equal(callNeedsKey(call('estimate_production', {})), false);
  assert.equal(callNeedsKey(call('summarize_news')), false);
  assert.equal(callNeedsKey({ method: 'tools/list' }), false);
});

test('the full sign-in issues a token that carries the NREL key to PVWatts', async () => {
  const h = harness();
  const { tokens } = await signIn(h);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.access_token.startsWith('pvs.'));
  assert.ok(!tokens.access_token.includes(NREL_KEY) && !tokens.refresh_token.includes(NREL_KEY));
  assert.equal(h.calls.filter(url => url.hostname.includes('nlr.gov')).length, 1, 'one key check at sign-in');

  const response = await mcp(h, estimateByCoordinates, { Authorization: `Bearer ${tokens.access_token}` });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.isError, undefined);
  assert.equal(h.calls.at(-1).searchParams.get('api_key'), NREL_KEY);
  assert.ok(!JSON.stringify(body).includes(NREL_KEY));
});

test('the consent page escapes client input and refuses framing', async () => {
  const h = harness();
  const clientId = await (async () => {
    const response = await h.send('/oauth/register', {
      method: 'POST', body: JSON.stringify({ client_name: '<script>alert(1)</script>', redirect_uris: [CLAUDE_CALLBACK] })
    });
    return (await response.json()).client_id;
  })();
  const { challenge } = pkce();
  const response = await h.send(`/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: '"><b>'
  })}`);
  const html = await response.text();
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('value="&quot;&gt;&lt;b&gt;"'));
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  // Pressing Enter submits the first button, which must be Connect, not Cancel.
  assert.match(html, /<form[\s\S]*?<button[^>]*value="allow"/);
});

test('untrusted clients and redirects get an error page, never a redirect', async () => {
  const h = harness();
  const clientId = await registerClient(h);
  const { challenge } = pkce();
  const base = { response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' };
  for (const params of [
    { ...base, client_id: clientId, redirect_uri: 'https://evil.example/cb' },
    { ...base, client_id: 'made-up-client', redirect_uri: CLAUDE_CALLBACK },
    { ...base, client_id: `${clientId.slice(0, -4)}AAAA`, redirect_uri: CLAUDE_CALLBACK }
  ]) {
    const response = await h.send(`/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('Location'), null);
  }
});

test('registration rejects unsafe redirect URIs', async () => {
  const h = harness();
  for (const uris of [[], ['http://evil.example/cb'], ['javascript:alert(1)'], ['https://ok.example/cb#frag'], 'https://x']) {
    const response = await h.send('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: uris }) });
    assert.equal(response.status, 400, JSON.stringify(uris));
  }
  const native = await h.send('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'http://127.0.0.1/callback'] }) });
  assert.equal(native.status, 201);
});

test('protocol errors redirect back to a registered client with state', async () => {
  const h = harness();
  const clientId = await registerClient(h);
  const plain = await h.send(`/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CALLBACK, code_challenge: 'x'.repeat(43), code_challenge_method: 'plain', state: 's1'
  })}`);
  assert.equal(plain.status, 302);
  const location = new URL(plain.headers.get('Location'));
  assert.equal(location.searchParams.get('error'), 'invalid_request');
  assert.equal(location.searchParams.get('state'), 's1');

  const { challenge } = pkce();
  const params = { response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's2' };
  const cancelled = await h.send('/oauth/authorize', form({ ...params, decision: 'deny' }));
  assert.equal(new URL(cancelled.headers.get('Location')).searchParams.get('error'), 'access_denied');
  const wrongResource = await h.send(`/oauth/authorize?${new URLSearchParams({ ...params, resource: 'https://other.example/mcp' })}`);
  assert.equal(new URL(wrongResource.headers.get('Location')).searchParams.get('error'), 'invalid_target');
});

test('a malformed or rejected NREL key re-shows the form instead of issuing a code', async () => {
  const h = harness({ rejectKeys: ['RevokedKey123456789'] });
  const clientId = await registerClient(h);
  const { challenge } = pkce();
  const params = { response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, code_challenge_method: 'S256' };
  for (const key of ['short', 'DEMO_KEY', 'has spaces in it!!', 'RevokedKey123456789']) {
    const response = await h.send('/oauth/authorize', form({ ...params, api_key: key, decision: 'allow' }));
    assert.equal(response.status, 400, key);
    assert.match(await response.text(), /class="error"/);
  }
});

test('codes are bound to the PKCE verifier, client, redirect, and a five-minute lifetime', async () => {
  const h = harness();
  const { clientId, code, verifier } = await signIn(h);
  const exchange = fields => h.send('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CALLBACK, client_id: clientId, code_verifier: verifier, ...fields }));
  assert.equal((await (await exchange({ code_verifier: pkce().verifier })).json()).error, 'invalid_grant');
  assert.equal((await (await exchange({ client_id: 'someone-else' })).json()).error, 'invalid_grant');
  assert.equal((await (await exchange({ redirect_uri: 'https://claude.ai/other' })).json()).error, 'invalid_grant');
  assert.equal((await (await exchange({ grant_type: 'password' })).json()).error, 'unsupported_grant_type');
  h.advance(6 * 60 * 1000);
  assert.equal((await exchange({})).status, 400);
});

test('an access token cannot stand in for a code, or a code for an access token', async () => {
  const h = harness();
  const { code, tokens } = await signIn(h);
  assert.equal((await mcp(h, estimateByCoordinates, { Authorization: `Bearer ${code}` })).status, 401);
  assert.equal((await mcp(h, estimateByCoordinates, { Authorization: `Bearer ${tokens.refresh_token}` })).status, 401);
  const asCode = await h.send('/oauth/token', form({ grant_type: 'authorization_code', code: tokens.access_token, code_verifier: 'a'.repeat(43) }));
  assert.equal((await asCode.json()).error, 'invalid_grant');
  // A token sealed under another secret is just as invalid.
  const forged = await seal('another-secret-that-is-at-least-32-characters', 'access', { k: 'StolenKey12345', exp: T0 / 1000 + 3600 });
  assert.equal((await mcp(h, estimateByCoordinates, { Authorization: `Bearer ${forged}` })).status, 401);
});

test('an expired access token is a 401 with the discovery challenge, and refresh rotates tokens', async () => {
  const h = harness();
  const { clientId, tokens } = await signIn(h);
  h.advance(61 * 60 * 1000);
  const expired = await mcp(h, estimateByCoordinates, { Authorization: `Bearer ${tokens.access_token}` });
  assert.equal(expired.status, 401);
  assert.match(expired.headers.get('WWW-Authenticate'), /resource_metadata=/);

  const refreshed = await h.send('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  const ok = await mcp(h, estimateByCoordinates, { Authorization: `Bearer ${next.access_token}` });
  assert.equal(ok.status, 200);
  assert.equal(h.calls.at(-1).searchParams.get('api_key'), NREL_KEY);

  const otherClient = await h.send('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: 'pvc.other' }));
  assert.equal((await otherClient.json()).error, 'invalid_grant');
  const garbage = await h.send('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: 'pvs.nope' }));
  assert.equal((await garbage.json()).error, 'invalid_grant');
});

test('client ID metadata documents and loopback redirects on any port work', async () => {
  const cimd = 'https://claude.ai/oauth/claude-code-client-metadata';
  const h = harness({ metadata: { [cimd]: { client_id: cimd, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'] } } });
  const { tokens } = await signIn(h, { clientId: cimd, redirectUri: 'http://localhost:53682/callback' });
  assert.ok(tokens.access_token);

  const mismatched = harness({ metadata: { [cimd]: { client_id: 'https://elsewhere.example/meta', redirect_uris: [CLAUDE_CALLBACK] } } });
  const { challenge } = pkce();
  const response = await mismatched.send(`/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: cimd, redirect_uri: CLAUDE_CALLBACK, code_challenge: challenge, code_challenge_method: 'S256'
  })}`);
  assert.equal(response.status, 400);
});

test('raw NREL keys in the header still work alongside OAuth', async () => {
  const h = harness();
  const response = await mcp(h, estimateByCoordinates, { Authorization: 'Bearer HeaderKey1234567' });
  assert.equal(response.status, 200);
  assert.equal(h.calls.at(-1).searchParams.get('api_key'), 'HeaderKey1234567');
  const malformed = await mcp(h, estimateByCoordinates, { Authorization: 'Bearer bad key!' });
  assert.equal(malformed.status, 401);
});

test('_routes.json sends every server path to the Function and the service worker skips them', () => {
  const routes = JSON.parse(readFileSync(new URL('../static/_routes.json', import.meta.url), 'utf8'));
  for (const path of ['/mcp', '/oauth/*', '/.well-known/*']) assert.ok(routes.include.includes(path), path);
  const sw = readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8');
  const pattern = new RegExp(/const SERVER_ROUTES = \/(.+)\/;/.exec(sw)[1]);
  for (const path of ['/mcp', '/oauth/authorize', '/.well-known/oauth-authorization-server']) assert.ok(pattern.test(path), path);
  for (const path of ['/', '/index.html', '/news.json', '/mcpish.js']) assert.ok(!pattern.test(path), path);
});
