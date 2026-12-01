/**
 * PVWatts Studio - OAuth 2.1 sign-in for the MCP endpoint.
 *
 * Hosted MCP clients such as claude.ai cannot send a custom Authorization
 * header; they connect without auth or through OAuth. This module is a small
 * authorization server whose only job is to carry the caller's own NREL key
 * into their client: the sign-in page asks for the key, and every code and
 * token handed out is that key sealed with AES-GCM under the deployment's
 * MCP_OAUTH_SECRET. Nothing is stored server-side, so it still runs as a
 * stateless Pages Function and rotating the secret signs everyone out.
 *
 * Supported: authorization code with PKCE (S256 only), refresh tokens (rotated
 * on use), dynamic client registration (RFC 7591), client ID metadata documents
 * (an https client_id), protected resource metadata (RFC 9728), and
 * authorization server metadata (RFC 8414). Every client is public
 * (token_endpoint_auth_method "none").
 */

import PVWatts from '../static/pvwatts_client.js';

const { PVWATTS_API_URL } = PVWatts;

export const SCOPE = 'pvwatts';
export const MCP_PATH = '/mcp';
const MIN_SECRET_LENGTH = 32;
const CODE_TTL_S = 5 * 60;
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 365 * 24 * 60 * 60;
const TOKEN_PREFIX = 'pvs.';
const CLIENT_PREFIX = 'pvc.';
const MAX_REDIRECT_URIS = 10;
const MAX_METADATA_BYTES = 16 * 1024;
const API_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '86400'
};

/** True when the deployment has a usable signing secret, so OAuth is on. */
export function oauthEnabled(env = {}) {
  return typeof env.MCP_OAUTH_SECRET === 'string' && env.MCP_OAUTH_SECRET.length >= MIN_SECRET_LENGTH;
}

export function isSealedToken(value) {
  return typeof value === 'string' && value.startsWith(TOKEN_PREFIX);
}

export function resourceMetadataUrl(origin) {
  return `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

// ---------------------------------------------------------------------------
// Sealing: AES-256-GCM with a key derived from MCP_OAUTH_SECRET by HKDF. The
// token type is bound in as additional data, so a code can never be replayed
// as an access token or a client ID as a refresh token.

const keyCache = new Map();

function deriveKey(secret) {
  if (!keyCache.has(secret)) {
    keyCache.set(secret, (async () => {
      const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('pvwatts-studio-mcp'), info: new TextEncoder().encode('oauth-seal-v1') },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    })());
  }
  return keyCache.get(secret);
}

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

export async function seal(secret, type, payload, prefix = TOKEN_PREFIX) {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(payload));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(type) }, key, data));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return prefix + base64url(out);
}

/** The payload, or null when the value is not a genuine, unexpired `type`. */
export async function unseal(secret, type, value, nowMs, prefix = TOKEN_PREFIX) {
  if (typeof value !== 'string' || !value.startsWith(prefix) || value.length > 4096) return null;
  try {
    const bytes = fromBase64url(value.slice(prefix.length));
    if (bytes.length < 29) return null;
    const key = await deriveKey(secret);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(type) },
      key,
      bytes.slice(12)
    );
    const payload = JSON.parse(new TextDecoder().decode(plain));
    if (payload.exp !== undefined && !(payload.exp * 1000 > nowMs)) return null;
    return payload;
  } catch (_error) {
    return null;
  }
}

/** The NREL key inside a valid access token, or null. */
export async function keyFromAccessToken(env, token, nowMs = Date.now()) {
  if (!oauthEnabled(env)) return null;
  const payload = await unseal(env.MCP_OAUTH_SECRET, 'access', token, nowMs);
  return payload && typeof payload.k === 'string' ? payload.k : null;
}

// ---------------------------------------------------------------------------
// Responses

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...extra }
  });
}

function oauthError(error, description, status = 400) {
  return json({ error, error_description: description }, status);
}

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff'
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function page(title, body, status = 200) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · PVWatts Studio</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px;
    background: radial-gradient(circle at 20% 0%, #00396E 0%, #001C36 45%, #000 100%); color: #F7FBFF;
    font: 400 0.95rem/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  main { width: 100%; max-width: 460px; background: rgba(0, 57, 110, 0.3); border: 1px solid rgba(90, 219, 255, 0.34);
    border-radius: 10px; padding: 28px 24px; box-shadow: 0 0 20px -5px rgba(255, 209, 64, 0.25); }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: 0.04em; color: #5ADBFF;
    font-size: 0.8rem; text-transform: uppercase; margin-bottom: 18px; }
  .brand img { width: 26px; height: 26px; }
  h1 { font-size: 1.25rem; margin: 0 0 10px; line-height: 1.3; }
  p { margin: 0 0 14px; color: #B8C7D5; }
  strong, code { color: #F7FBFF; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85em; word-break: break-all; }
  a { color: #5ADBFF; }
  label { display: block; font-size: 0.775rem; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; margin: 18px 0 6px; }
  input[type=password] { width: 100%; padding: 11px 12px; border-radius: 6px; border: 1px solid rgba(90, 219, 255, 0.34);
    background: #071A2B; color: #F7FBFF; font: 700 0.9rem ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  input[type=password]:focus { outline: 2px solid #00B5F1; outline-offset: 1px; }
  /* Connect comes first in the DOM so pressing Enter submits it; it still sits on the right. */
  .actions { display: flex; flex-direction: row-reverse; gap: 10px; margin-top: 18px; flex-wrap: wrap-reverse; }
  button { flex: 1 1 140px; padding: 11px 14px; border-radius: 6px; font-family: inherit; font-size: 0.9rem; font-weight: 700;
    cursor: pointer; border: 1px solid rgba(90, 219, 255, 0.34); background: transparent; color: #F7FBFF; }
  button.primary { background: #1257D1; border-color: #1257D1; }
  button:hover { filter: brightness(1.15); }
  .error { border-left: 3px solid #FB471F; padding: 8px 12px; background: rgba(251, 71, 31, 0.12); color: #F7FBFF; border-radius: 4px; }
  .fine { font-size: 0.8rem; margin-top: 18px; }
</style>
</head>
<body>
<main>
<div class="brand"><img src="/favicon.svg" alt="">PVWatts Studio</div>
${body}
</main>
</body>
</html>`;
  return new Response(html, { status, headers: PAGE_HEADERS });
}

function errorPage(message, status = 400) {
  return page('Cannot connect', `<h1>This connection request can't be completed</h1><p class="error">${escapeHtml(message)}</p>
<p>Start the connection again from your MCP client. If it keeps failing, remove and re-add the connector.</p>`, status);
}

// ---------------------------------------------------------------------------
// Metadata

function protectedResourceMetadata(origin) {
  return {
    resource: `${origin}${MCP_PATH}`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'PVWatts Studio',
    resource_documentation: 'https://github.com/jacob-card-howe/pvwatts-studio/blob/main/docs/mcp.md'
  };
}

function authorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: 'https://github.com/jacob-card-howe/pvwatts-studio/blob/main/docs/mcp.md'
  };
}

// ---------------------------------------------------------------------------
// Clients

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** A redirect URI a public client may register: https, http on loopback, or a private-use scheme. */
function acceptableRedirectUri(value) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  let url;
  try {
    url = new URL(value);
  } catch (_error) {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
  // Native apps use private-use schemes (cursor://, vscode://). Never script-capable ones.
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !['javascript:', 'data:', 'file:', 'blob:', 'vbscript:', 'about:'].includes(url.protocol);
}

/** Exact match, except that loopback redirects may use any port (RFC 8252 section 7.3). */
function redirectMatches(registered, requested) {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return a.protocol === 'http:' && b.protocol === 'http:' && isLoopbackHost(a.hostname) && a.hostname === b.hostname &&
      a.pathname === b.pathname && a.search === b.search;
  } catch (_error) {
    return false;
  }
}

function isMetadataDocumentUrl(clientId) {
  try {
    const url = new URL(clientId);
    return url.protocol === 'https:' && url.pathname !== '/' && !url.hash && !url.username && !url.password;
  } catch (_error) {
    return false;
  }
}

/**
 * Resolve a client_id to its name and redirect URIs. Registered clients carry
 * their own sealed registration; an https client_id is a client ID metadata
 * document fetched from that URL.
 */
async function resolveClient(clientId, env, { fetchImpl, now }) {
  if (typeof clientId !== 'string' || !clientId) throw new Error('The request has no client_id.');
  if (clientId.startsWith(CLIENT_PREFIX)) {
    const client = await unseal(env.MCP_OAUTH_SECRET, 'client', clientId, now(), CLIENT_PREFIX);
    if (!client || !Array.isArray(client.ru)) throw new Error('This client registration is not recognized. Remove and re-add the connector.');
    return { name: client.n || null, redirectUris: client.ru };
  }
  if (isMetadataDocumentUrl(clientId)) {
    let doc;
    try {
      const response = await fetchImpl(clientId, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_METADATA_BYTES) throw new Error('document too large');
      doc = JSON.parse(text);
    } catch (error) {
      throw new Error(`The client's metadata document could not be loaded (${error.message}).`);
    }
    if (!doc || doc.client_id !== clientId) throw new Error("The client's metadata document does not name this client_id.");
    const redirectUris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter(acceptableRedirectUri) : [];
    if (!redirectUris.length) throw new Error("The client's metadata document lists no usable redirect_uris.");
    return { name: typeof doc.client_name === 'string' ? doc.client_name.slice(0, 100) : new URL(clientId).hostname, redirectUris };
  }
  throw new Error('This client_id is not recognized. Remove and re-add the connector.');
}

async function register(request, env, { now }) {
  let body;
  try {
    body = await request.json();
  } catch (_error) {
    return oauthError('invalid_client_metadata', 'The registration request must be a JSON object.');
  }
  if (!body || typeof body !== 'object') return oauthError('invalid_client_metadata', 'The registration request must be a JSON object.');
  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > MAX_REDIRECT_URIS) {
    return oauthError('invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs.`);
  }
  const bad = redirectUris.find(uri => !acceptableRedirectUri(uri));
  if (bad !== undefined) return oauthError('invalid_redirect_uri', `Unsupported redirect URI: ${String(bad).slice(0, 200)}`);
  const grantTypes = body.grant_types ?? ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grantTypes) || grantTypes.some(grant => !['authorization_code', 'refresh_token'].includes(grant))) {
    return oauthError('invalid_client_metadata', 'Only the authorization_code and refresh_token grants are supported.');
  }
  const name = typeof body.client_name === 'string' ? body.client_name.trim().slice(0, 100) : '';
  const clientId = await seal(env.MCP_OAUTH_SECRET, 'client', { ru: redirectUris, ...(name ? { n: name } : {}) }, CLIENT_PREFIX);
  return json({
    client_id: clientId,
    client_id_issued_at: Math.floor(now() / 1000),
    redirect_uris: redirectUris,
    ...(name ? { client_name: name } : {}),
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPE
  }, 201);
}

// ---------------------------------------------------------------------------
// Authorization endpoint

const AUTHORIZE_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

function redirectWith(redirectUri, params) {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, value);
  }
  return new Response(null, { status: 302, headers: { Location: url.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

function sameResource(requested, origin) {
  const expected = `${origin}${MCP_PATH}`;
  const trimmed = String(requested).replace(/\/+$/, '');
  return trimmed === expected || trimmed === origin;
}

/**
 * Check an authorization request. Returns { page } when the client or its
 * redirect cannot be trusted (shown here, never redirected), { redirect } for
 * errors the client should receive, or { ok } with the validated request.
 */
async function validateAuthorization(params, env, origin, deps) {
  let client;
  try {
    client = await resolveClient(params.client_id, env, deps);
  } catch (error) {
    return { page: errorPage(error.message) };
  }
  let redirectUri = params.redirect_uri;
  if (!redirectUri) {
    if (client.redirectUris.length !== 1) return { page: errorPage('The request has no redirect_uri.') };
    redirectUri = client.redirectUris[0];
  } else if (!client.redirectUris.some(registered => redirectMatches(registered, redirectUri))) {
    return { page: errorPage('The redirect_uri is not registered for this client.') };
  }
  const fail = (error, description) => ({ redirect: redirectWith(redirectUri, { error, error_description: description, state: params.state, iss: origin }) });
  if (params.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
  if (!params.code_challenge || params.code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge)) return fail('invalid_request', 'The code_challenge is malformed.');
  if (params.resource && !sameResource(params.resource, origin)) return fail('invalid_target', `The resource must be ${origin}${MCP_PATH}.`);
  if (params.scope && !params.scope.split(/\s+/).filter(Boolean).every(scope => scope === SCOPE)) {
    return fail('invalid_scope', `The only scope is "${SCOPE}".`);
  }
  return { ok: { ...params, redirect_uri: redirectUri, clientName: client.name, explicitRedirect: Boolean(params.redirect_uri) } };
}

function consentPage(request, { error, status = 200 } = {}) {
  const target = new URL(request.redirect_uri);
  const destination = target.protocol === 'https:' || target.protocol === 'http:' ? target.host : `${target.protocol}//`;
  const clientName = request.clientName || destination;
  const hidden = AUTHORIZE_FIELDS
    .filter(name => request[name] !== undefined && request[name] !== null && request[name] !== '')
    .map(name => `<input type="hidden" name="${name}" value="${escapeHtml(request[name])}">`)
    .join('\n');
  return page('Connect', `<h1>Connect ${escapeHtml(clientName)} to PVWatts Studio</h1>
<p>PVWatts Studio runs your estimates on the official PVWatts v8 API with <strong>your own NREL developer key</strong>, so they count against your quota, not a shared one. Don't have one? <a href="https://developer.nlr.gov/signup/" target="_blank" rel="noopener noreferrer">Get a free key</a>.</p>
<p>The key is sealed into the access token sent back to <code>${escapeHtml(destination)}</code>. PVWatts Studio doesn't store or log it, and forwards it only to PVWatts.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">
${hidden}
<label for="api_key">NREL API key</label>
<input type="password" id="api_key" name="api_key" required autocomplete="off" spellcheck="false" autocapitalize="off" minlength="8" maxlength="128" pattern="[A-Za-z0-9_\\-]{8,128}" autofocus>
<div class="actions">
<button type="submit" name="decision" value="allow" class="primary">Connect</button>
<button type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
</div>
</form>
<p class="fine">To disconnect later, remove the connector in your client. To revoke the key itself, regenerate it at developer.nlr.gov.</p>`, status);
}

/** Ask PVWatts whether the key is real. Only a definite rejection blocks sign-in. */
async function checkKey(apiKey, fetchImpl) {
  const query = new URLSearchParams({
    api_key: apiKey, lat: '39.74', lon: '-105.18', system_capacity: '4', module_type: '0', losses: '14.08', array_type: '1', tilt: '20', azimuth: '180'
  });
  try {
    const response = await fetchImpl(`${PVWATTS_API_URL}?${query}`, { signal: AbortSignal.timeout(8000) });
    if (response.status === 401 || response.status === 403) return 'NREL rejected this key. Check that it was copied in full, or generate a new one.';
  } catch (_error) {
    // PVWatts unreachable: let the user through; a bad key will surface on the first estimate.
  }
  return null;
}

async function authorize(request, env, origin, deps) {
  const url = new URL(request.url);
  let params;
  let form = null;
  if (request.method === 'POST') {
    try {
      form = await request.formData();
    } catch (_error) {
      return errorPage('The form could not be read.');
    }
    params = Object.fromEntries(AUTHORIZE_FIELDS.map(name => [name, form.get(name) ?? undefined]));
  } else {
    params = Object.fromEntries(AUTHORIZE_FIELDS.map(name => [name, url.searchParams.get(name) ?? undefined]));
  }

  const checked = await validateAuthorization(params, env, origin, deps);
  if (checked.page) return checked.page;
  if (checked.redirect) return checked.redirect;
  const valid = checked.ok;
  if (!form) return consentPage(valid);

  if (form.get('decision') !== 'allow') {
    return redirectWith(valid.redirect_uri, { error: 'access_denied', error_description: 'The user cancelled sign-in.', state: valid.state, iss: origin });
  }
  const apiKey = String(form.get('api_key') || '').trim();
  if (!API_KEY_PATTERN.test(apiKey) || apiKey === 'DEMO_KEY') {
    return consentPage(valid, { error: 'Enter your own NREL API key: 8 to 128 letters, digits, dashes, or underscores.', status: 400 });
  }
  const problem = await checkKey(apiKey, deps.fetchImpl);
  if (problem) return consentPage(valid, { error: problem, status: 400 });

  const code = await seal(env.MCP_OAUTH_SECRET, 'code', {
    k: apiKey,
    cid: valid.client_id,
    ru: valid.explicitRedirect ? valid.redirect_uri : null,
    cc: valid.code_challenge,
    exp: Math.floor(deps.now() / 1000) + CODE_TTL_S
  });
  return redirectWith(valid.redirect_uri, { code, state: valid.state, iss: origin });
}

// ---------------------------------------------------------------------------
// Token endpoint

async function pkceMatches(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return base64url(digest) === challenge;
}

async function issueTokens(env, apiKey, clientId, now) {
  const issued = Math.floor(now() / 1000);
  return json({
    access_token: await seal(env.MCP_OAUTH_SECRET, 'access', { k: apiKey, cid: clientId, exp: issued + ACCESS_TTL_S }),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: await seal(env.MCP_OAUTH_SECRET, 'refresh', { k: apiKey, cid: clientId, exp: issued + REFRESH_TTL_S }),
    scope: SCOPE
  });
}

async function token(request, env, origin, { now }) {
  let form;
  try {
    form = new URLSearchParams(await request.text());
  } catch (_error) {
    return oauthError('invalid_request', 'Send the token request as application/x-www-form-urlencoded.');
  }
  const grant = form.get('grant_type');
  const clientId = form.get('client_id');
  const resource = form.get('resource');
  if (resource && !sameResource(resource, origin)) return oauthError('invalid_target', `The resource must be ${origin}${MCP_PATH}.`);

  if (grant === 'authorization_code') {
    const code = await unseal(env.MCP_OAUTH_SECRET, 'code', form.get('code'), now());
    if (!code) return oauthError('invalid_grant', 'The authorization code is invalid or has expired.');
    if (clientId && clientId !== code.cid) return oauthError('invalid_grant', 'The authorization code was issued to another client.');
    if (code.ru && form.get('redirect_uri') !== code.ru) return oauthError('invalid_grant', 'The redirect_uri does not match the authorization request.');
    if (!(await pkceMatches(form.get('code_verifier'), code.cc))) return oauthError('invalid_grant', 'The code_verifier does not match the code_challenge.');
    return issueTokens(env, code.k, code.cid, now);
  }

  if (grant === 'refresh_token') {
    const refresh = await unseal(env.MCP_OAUTH_SECRET, 'refresh', form.get('refresh_token'), now());
    if (!refresh) return oauthError('invalid_grant', 'The refresh token is invalid or has expired. Sign in again.');
    if (clientId && clientId !== refresh.cid) return oauthError('invalid_grant', 'The refresh token was issued to another client.');
    return issueTokens(env, refresh.k, refresh.cid, now);
  }

  return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

// ---------------------------------------------------------------------------
// Router

/**
 * Serve the OAuth and discovery routes. Returns null for any other path so the
 * caller can fall through to the MCP endpoint or the static site. When OAuth is
 * not configured these paths are 404s and the server is header-key only.
 */
export async function handleOAuthRequest(request, env = {}, { fetchImpl = fetch, now = Date.now } = {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const routes = {
    '/.well-known/oauth-protected-resource': 'prm',
    [`/.well-known/oauth-protected-resource${MCP_PATH}`]: 'prm',
    '/.well-known/oauth-authorization-server': 'asm',
    '/oauth/register': 'register',
    '/oauth/authorize': 'authorize',
    '/oauth/token': 'token'
  };
  const route = routes[path];
  if (!route) return null;
  if (!oauthEnabled(env)) return json({ error: 'not_found', error_description: 'OAuth sign-in is not enabled on this deployment.' }, 404);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  const origin = url.origin;
  const deps = { fetchImpl, now };
  const allow = methods => (methods.includes(request.method) ? null : json({ error: 'method_not_allowed' }, 405, { Allow: methods.join(', ') }));

  switch (route) {
    case 'prm':
      return allow(['GET', 'HEAD']) || json(protectedResourceMetadata(origin), 200, { 'Cache-Control': 'public, max-age=300' });
    case 'asm':
      return allow(['GET', 'HEAD']) || json(authorizationServerMetadata(origin), 200, { 'Cache-Control': 'public, max-age=300' });
    case 'register':
      return allow(['POST']) || register(request, env, deps);
    case 'authorize':
      return allow(['GET', 'POST']) || authorize(request, env, origin, deps);
    case 'token':
      return allow(['POST']) || token(request, env, origin, deps);
    default:
      return null;
  }
}
