import { inventoryTools, isWriteTool, performInventory, type ToolResult } from './inventory.ts';
import { rpcError, rpcResult, SERVER_INSTRUCTIONS, toolCallId, type RpcId } from './mcp.ts';
import { AuthError, createConnection, resolveActor, type Deps } from './session.ts';
import { userInventory } from './user-api.ts';

const WRITE_NAMES = new Set(inventoryTools.filter(tool => isWriteTool(tool.name)).map(tool => tool.name));

function publicLinks(deps: Deps) {
  const origin = deps.url.replace(/\/+$/, '').replace(/^http:\/\//, 'https://');
  const base = `${origin}/functions/v1/freezer-mcp`;
  return { connect: `${base}/connect`, mcp: `${base}/mcp` };
}

function connectInstructions(deps: Deps): string {
  const links = publicLinks(deps);
  return [
    'Connect your freezer to Grok Bot',
    '',
    'Supabase serves Edge Function pages as plain text, so this address is a sign-in API rather than a web form.',
    'Each person creates a token with their own freezer account. Do not share tokens.',
    '',
    'Create your token. Replace YOUR_EMAIL and YOUR_PASSWORD with the freezer login already used on the phone:',
    '',
    `curl -sS -X POST '${links.connect}' -H 'Content-Type: application/json' -d '{"email":"YOUR_EMAIL","password":"YOUR_PASSWORD"}'`,
    '',
    'PowerShell:',
    '',
    "$body = @{ email = 'YOUR_EMAIL'; password = 'YOUR_PASSWORD' } | ConvertTo-Json",
    `Invoke-RestMethod -Method Post -Uri '${links.connect}' -ContentType 'application/json' -Body $body`,
    '',
    'To sign out your other Grok connections, add "revoke_others": true. That affects only your tokens.',
    'The authorization value is shown once. In Grok Bot:',
    '1. Open Connect apps and choose Add a custom connector.',
    '2. Name it Freezer Inventory and your name.',
    '3. Set Type to Remote HTTPS.',
    `4. Set Server URL to ${links.mcp}`,
    '5. Add an HTTP header named Authorization with the authorization value from the response.',
    '6. Leave OAuth Client ID empty and choose Add plugin.',
    '',
    'Your spouse does the same on their own Grok Bot with their own freezer login.',
    'A shared token would record both people as one person, and Undo would no longer match the phone app.',
    '',
  ].join('\n');
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(), ...extra } });
}

function cors(): Record<string, string> {
  return { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS' };
}

function bearer(request: Request): string | null {
  const match = /^(?:Bearer\s+)(\S+)$/i.exec(request.headers.get('Authorization') ?? '');
  return match?.[1] ?? null;
}

async function readLimited(request: Request, limit: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) throw new Error('too large');
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(body);
}

function toolResponse(id: RpcId, result: ToolResult) {
  return rpcResult(id, {
    content: [{ type: 'text', text: result.text }],
    structuredContent: result.structured,
    isError: result.isError,
  });
}

async function mcp(request: Request, deps: Deps): Promise<Response> {
  if (request.method === 'GET' || request.method === 'DELETE') {
    return json({ jsonrpc: '2.0', error: { code: -32000, message: 'This server accepts POST requests only.' }, id: null }, 405);
  }
  let raw: unknown;
  try { raw = JSON.parse(await readLimited(request, 100_000)); } catch {
    return json(rpcError(null, -32700, 'The request was not valid JSON.'), 400);
  }
  const message = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const id = message && ('id' in message) ? message.id as RpcId : undefined;
  if (!message || typeof message.method !== 'string') return json(rpcError(id ?? null, -32600, 'Invalid request.'), 400);
  if (id === undefined) return new Response(null, { status: 202, headers: cors() });
  const token = bearer(request);
  if (!token) {
    return json(rpcError(id, -32001, `Sign in at ${publicLinks(deps).connect} with your own freezer account, then send that token as Authorization: Bearer.`), 401, { 'WWW-Authenticate': 'Bearer realm="freezer-inventory"' });
  }
  let actor;
  try { actor = await resolveActor(deps, token); } catch (error) {
    const status = error instanceof AuthError ? error.status : 401;
    const text = error instanceof Error ? error.message : 'Sign in required.';
    return json(rpcError(id, -32001, text), status, { 'WWW-Authenticate': 'Bearer realm="freezer-inventory"' });
  }
  if (message.method === 'initialize') {
    const requested = (message.params as { protocolVersion?: string } | undefined)?.protocolVersion;
    const version = requested === '2025-03-26' || requested === '2025-11-25' ? requested : '2025-06-18';
    return json(rpcResult(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'freezer-inventory', version: '1.0.0' }, instructions: SERVER_INSTRUCTIONS }));
  }
  if (message.method === 'ping') return json(rpcResult(id, {}));
  if (message.method === 'tools/list') return json(rpcResult(id, { tools: inventoryTools }));
  if (message.method !== 'tools/call') return json(rpcError(id, -32601, `Unsupported method ${message.method}.`), 400);
  const params = message.params as { name?: string; arguments?: unknown } | undefined;
  if (!params || typeof params.name !== 'string') return json(rpcError(id, -32602, 'Tool name required.'), 400);
  const callId = toolCallId(message.params);
  if (callId && WRITE_NAMES.has(params.name)) {
    const claim = await deps.fetch(`${deps.url}/rest/v1/rpc/mcp_claim_tool_call`, {
      method: 'POST',
      headers: { apikey: deps.serviceKey, Authorization: `Bearer ${deps.serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_user_id: actor.userId, p_call_id: callId }),
      signal: AbortSignal.timeout(15000),
    }).then(response => response.ok ? response.json() : null).catch(() => null) as { status?: string; result?: ToolResult } | null;
    if (claim?.status === 'done' && claim.result) return json(toolResponse(id, claim.result));
    if (claim?.status === 'busy') return json(toolResponse(id, { text: 'This update is already running. Check the freezer before trying it again.', structured: { ok: false }, isError: true, cache: false }));
  }
  const result = await performInventory(userInventory(deps, actor.accessToken, actor.userId), params.name, params.arguments ?? {}, deps.randomUUID ?? (() => crypto.randomUUID()));
  if (callId && WRITE_NAMES.has(params.name) && result.cache) {
    await deps.fetch(`${deps.url}/rest/v1/rpc/mcp_finish_tool_call`, {
      method: 'POST',
      headers: { apikey: deps.serviceKey, Authorization: `Bearer ${deps.serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_user_id: actor.userId, p_call_id: callId, p_result: { text: result.text, structured: result.structured, isError: result.isError, cache: true } }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => undefined);
  }
  return json(toolResponse(id, result));
}

async function connect(request: Request, deps: Deps): Promise<Response> {
  if (request.method === 'GET') {
    return new Response(connectInstructions(deps), { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
  }
  if (request.method !== 'POST') return json({ error: 'Send your freezer email and password as JSON.' }, 405);
  let email = '';
  let password = '';
  let revoke = false;
  try {
    const type = request.headers.get('Content-Type') ?? '';
    const raw = await readLimited(request, 20_000);
    if (type.includes('application/json')) {
      const body = JSON.parse(raw);
      email = String(body.email ?? '');
      password = String(body.password ?? '');
      revoke = body.revoke_others === true;
    } else {
      const form = new URLSearchParams(raw);
      email = form.get('email') ?? '';
      password = form.get('password') ?? '';
      revoke = form.get('revoke_others') === 'on' || form.get('revoke_others') === 'true';
    }
  } catch {
    return json({ error: 'The sign-in request could not be read.' }, 400);
  }
  try {
    const token = await createConnection(deps, email, password, revoke);
    const links = publicLinks(deps);
    return json({ token, authorization: `Bearer ${token}`, mcp: links.mcp, connect: links.connect, message: 'Shown once. Paste authorization into your own Grok Bot only. Do not share it.' });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 400;
    const message = error instanceof Error ? error.message : 'Could not sign in.';
    return json({ error: message }, status);
  }
}

export async function handle(request: Request, deps: Deps): Promise<Response> {
  if (!deps.url || !deps.anonKey || !deps.serviceKey) return json({ error: 'Freezer MCP is not configured.' }, 503);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  if (path.endsWith('/connect')) return connect(request, deps);
  if (request.method === 'GET') {
    const links = publicLinks(deps);
    return json({ name: 'freezer-inventory', mcp: links.mcp, connect: links.connect, auth: 'Each person creates a token at the connect address with their own freezer account and pastes it into their own Grok Bot as Authorization: Bearer. Do not share tokens.' });
  }
  return mcp(request, deps);
}
