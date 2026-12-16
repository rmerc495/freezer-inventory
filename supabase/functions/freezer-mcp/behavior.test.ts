import { describe, expect, it } from 'vitest';
import { matchesInventory as appSearch } from '../../../src/inventory-search';
import { performInventory, resolveFreezer, type Freezer, type InventoryApi, type RecentOperation, type StockItem } from './inventory';
import { matchesInventory as mcpSearch } from './search';
import { handle } from './handler';
import { bytesToBase64Url, type Deps } from './session';

const chest: Freezer = { id: '11111111-1111-4111-8111-111111111111', name: 'Chest Freez', is_default: false };
const inside: Freezer = { id: '22222222-2222-4222-8222-222222222222', name: 'Inside Freezer', is_default: true };
const household = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Our Freezer' };

function item(partial: Partial<StockItem> & Pick<StockItem, 'id' | 'name' | 'freezer_id' | 'quantity'>): StockItem {
  return { normalized_name: partial.name.trim().replace(/\s+/g, ' ').toLowerCase(), updated_at: '2026-12-01T00:00:00Z', tags: [], synonyms: [], ...partial };
}

function api(options: { freezers?: Freezer[]; items?: StockItem[]; recent?: RecentOperation[]; userId?: string; rpc?: InventoryApi['rpc'] }): InventoryApi & { calls: { name: string; args: Record<string, unknown> }[] } {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    userId: options.userId ?? 'user-ryan',
    households: async () => [household],
    freezers: async () => options.freezers ?? [chest, inside],
    items: async () => options.items ?? [],
    recent: async () => options.recent ?? [],
    spelling: async () => null,
    rpc: options.rpc ?? (async (name, args) => { calls.push({ name, args }); return args.p_operation_id ?? args.p_undo_id; }),
  };
}

let sequence = 0;
const ids = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;

describe('freezer names', () => {
  const freezers = [chest, inside];
  it('does not guess a freezer for an add when more than one exists', () => {
    expect(resolveFreezer(freezers, undefined, 'required')).toMatchObject({ ok: false });
    expect(resolveFreezer(freezers, 'freezer', 'required')).toMatchObject({ ok: false });
  });
  it('matches a spoken freezer without treating the shared word freezer as a choice', () => {
    expect(resolveFreezer(freezers, 'chest', 'required')).toMatchObject({ ok: true, freezer: chest });
    expect(resolveFreezer(freezers, 'Inside Freezer', 'required')).toMatchObject({ ok: true, freezer: inside });
    expect(resolveFreezer([chest], undefined, 'required')).toMatchObject({ ok: true, freezer: chest });
  });
});

describe('inventory tool behavior', () => {
  it('uses the same search as the phone app', () => {
    const foods = [{ name: 'Broccoli Florets', tags: ['vegetables'], synonyms: ['broccoli'] }, { name: 'Peas' }, { name: 'Chicken Thighs' }];
    for (const food of foods) for (const query of ['vegetables', 'brocoli', 'peas', 'chick', 'pie', '  ']) expect(mcpSearch(food, query)).toBe(appSearch(food, query));
  });

  it('refuses an ambiguous batch before any save', async () => {
    const client = api({ items: [item({ id: 'p1', name: 'Peas', freezer_id: chest.id, quantity: 2 }), item({ id: 'p2', name: 'Peas', freezer_id: inside.id, quantity: 1 })] });
    const result = await performInventory(client, 'apply_inventory', { changes: [{ action: 'add', name: 'Corn', quantity: 1, freezer: 'Chest Freez' }, { action: 'remove', name: 'Peas', quantity: 1 }] }, ids);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('more than one freezer');
    expect(client.calls).toEqual([]);
  });

  it('adds one food through submit_inventory_item and several through bulk_add_inventory', async () => {
    const client = api({});
    const one = await performInventory(client, 'add_items', { freezer: 'chest', name: 'peas', quantity: 2 }, ids);
    expect(one.isError).toBe(false);
    expect(client.calls.map(call => call.name)).toEqual(['submit_inventory_item']);
    expect(client.calls[0].args).toMatchObject({ p_freezer_id: chest.id, p_name: 'peas', p_delta: 2 });
    client.calls.length = 0;
    const many = await performInventory(client, 'apply_inventory', { changes: [{ action: 'add', name: 'Peas', quantity: 1, freezer: 'Chest Freez' }, { action: 'add', name: 'Corn', quantity: 3, freezer: 'chest' }] }, ids);
    expect(many.text).toContain('Chest Freez');
    expect(client.calls.map(call => call.name)).toEqual(['bulk_add_inventory']);
    expect(client.calls[0].args.p_items).toEqual([{ name: 'Peas', quantity: 1 }, { name: 'Corn', quantity: 3 }]);
  });

  it('keeps adds on different freezers as separate submits around a removal', async () => {
    const client = api({ items: [item({ id: 'ice', name: 'Ice Cream', freezer_id: inside.id, quantity: 2 })] });
    await performInventory(client, 'apply_inventory', { changes: [
      { action: 'add', name: 'Peas', quantity: 1, freezer: 'Chest Freez' },
      { action: 'remove', name: 'Ice Cream', quantity: 1, freezer: 'Inside Freezer' },
      { action: 'add', name: 'Corn', quantity: 1, freezer: 'Chest Freez' },
    ] }, ids);
    expect(client.calls.map(call => call.name)).toEqual(['submit_inventory_item', 'change_inventory', 'submit_inventory_item']);
    expect(client.calls[1].args).toMatchObject({ p_item_id: 'ice', p_delta: -1, p_freezer_id: inside.id });
  });

  it('removes from the only freezer that has the food and names it', async () => {
    const client = api({ items: [item({ id: 'peas', name: 'Peas', freezer_id: chest.id, quantity: 4 })] });
    const result = await performInventory(client, 'remove_items', { name: 'peas', quantity: 1 }, ids);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Chest Freez');
    expect(client.calls[0].args).toMatchObject({ p_delta: -1, p_item_id: 'peas' });
  });

  it('sets a quantity through a delta and undoes it when the count changes underneath', async () => {
    const peas = item({ id: 'peas', name: 'Peas', freezer_id: chest.id, quantity: 5 });
    const same = api({ items: [peas] });
    const unchanged = await performInventory(same, 'set_quantity', { name: 'Peas', freezer: 'chest', quantity: 5 }, ids);
    expect(unchanged.text).toContain('already 5');
    expect(same.calls).toEqual([]);
    const raced = api({
      items: [peas],
      rpc: async (name, args) => {
        raced.calls.push({ name, args });
        if (name === 'change_inventory') peas.quantity = peas.quantity + 1 + Number(args.p_delta);
        return args.p_operation_id ?? args.p_undo_id;
      },
    });
    const result = await performInventory(raced, 'set_quantity', { name: 'Peas', freezer: 'Chest Freez', quantity: 3 }, ids);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('undone');
    expect(raced.calls.map(call => call.name)).toEqual(['change_inventory', 'undo_inventory']);
    expect(raced.calls[0].args.p_delta).toBe(-2);
  });

  it('moves a stated quantity through move_inventory', async () => {
    const client = api({ items: [item({ id: 'peas', name: 'Peas', freezer_id: chest.id, quantity: 4 })] });
    const result = await performInventory(client, 'move_items', { name: 'Peas', quantity: 2, to_freezer: 'inside' }, ids);
    expect(result.text).toContain('Chest Freez');
    expect(result.text).toContain('Inside Freezer');
    expect(client.calls[0]).toMatchObject({ name: 'move_inventory', args: { p_item_id: 'peas', p_to_freezer_id: inside.id, p_quantity: 2 } });
  });

  it('undoes the signed-in person\'s latest change when no id is given', async () => {
    const recent: RecentOperation[] = [
      { id: '99999999-9999-4999-8999-999999999999', kind: 'change', undo_of: null, created_at: '2026-12-16T00:00:00Z', actor_id: 'user-ryan', request: { name: 'peas', delta: 1 } },
      { id: '88888888-8888-4888-8888-888888888888', kind: 'change', undo_of: null, created_at: '2026-12-15T00:00:00Z', actor_id: 'user-wife', request: { name: 'corn', delta: 1 } },
    ];
    const client = api({ recent });
    const result = await performInventory(client, 'undo', {}, ids);
    expect(result.isError).toBe(false);
    expect(client.calls[0].args.p_operation_id).toBe(recent[0].id);
    expect(client.calls[0].name).toBe('undo_inventory');
  });

  it('stops a confirmed rejection without hiding the earlier save', async () => {
    const { InventoryError } = await import('./inventory');
    const client = api({
      items: [item({ id: 'ice', name: 'Ice Cream', freezer_id: inside.id, quantity: 1 })],
      rpc: async (name, args) => {
        client.calls.push({ name, args });
        if (name === 'change_inventory') throw new InventoryError('Quantity would be negative or too large', false);
        return args.p_operation_id ?? args.p_undo_id;
      },
    });
    const result = await performInventory(client, 'apply_inventory', { changes: [
      { action: 'add', name: 'Peas', quantity: 1, freezer: 'chest' },
      { action: 'remove', name: 'Ice Cream', quantity: 1 },
    ] }, ids);
    expect(result.text).toContain('Added 1 Peas');
    expect(result.text).toContain('negative');
    expect(result.isError).toBe(true);
    expect(client.calls.map(call => call.name)).toEqual(['submit_inventory_item', 'change_inventory']);
  });
});

function token(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.sig`;
}

function backend(options: { password?: string; begin?: 'ready' | 'refresh' | 'busy' | 'done'; userId?: string } = {}) {
  const serviceKey = 'service-key';
  const anonKey = 'anon-key';
  const userId = options.userId ?? 'user-ryan';
  const access = token({ role: 'authenticated', sub: userId });
  const refreshed = token({ role: 'authenticated', sub: userId, ver: 2 });
  const connections = new Map<string, { userId: string; access: string; refresh: string }>();
  const calls: { url: string; authorization: string; body: Record<string, unknown> | null }[] = [];
  const finished = new Map<string, unknown>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ url, authorization: headers.get('authorization') ?? '', body });
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('grant_type=password')) {
      if (headers.get('apikey') !== anonKey || headers.get('authorization')) return json(500, { error: 'password grant used the wrong key' });
      if (body?.password !== (options.password ?? 'correct-password')) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: access, refresh_token: 'refresh-secret', expires_in: 3600, user: { id: userId, email_confirmed_at: '2026-01-01T00:00:00Z' } });
    }
    if (url.includes('grant_type=refresh_token')) {
      if (headers.get('authorization')) return json(500, { error: 'refresh used a bearer' });
      return json(200, { access_token: refreshed, refresh_token: 'refresh-next', expires_in: 3600, user: { id: userId } });
    }
    if (url.endsWith('/auth/v1/user')) return json(headers.get('authorization') === `Bearer ${access}` ? 200 : 401, headers.get('authorization') === `Bearer ${access}` ? { id: userId } : { message: 'bad' });
    if (url.endsWith('/rpc/mcp_note_sign_in')) return json(200, options.password === 'limited' ? false : true);
    if (url.endsWith('/rpc/mcp_save_connection')) {
      connections.set(String(body?.p_token_hash), { userId: String(body?.p_user_id), access: String(body?.p_access_ciphertext), refresh: String(body?.p_refresh_ciphertext) });
      return json(200, 'connection-id');
    }
    if (url.endsWith('/rpc/mcp_begin_use')) {
      const saved = connections.get(String(body?.p_token_hash));
      if (!saved) return json(200, { status: 'missing' });
      if (options.begin === 'busy') return json(200, { status: 'busy' });
      if (options.begin === 'refresh') { options.begin = 'ready'; return json(200, { status: 'refresh', user_id: saved.userId, refresh_ciphertext: saved.refresh }); }
      return json(200, { status: 'ready', user_id: saved.userId, access_ciphertext: saved.access });
    }
    if (url.endsWith('/rpc/mcp_store_tokens')) return json(200, null);
    if (url.endsWith('/rpc/mcp_release_refresh')) return json(200, null);
    if (url.endsWith('/rpc/mcp_claim_tool_call')) {
      const key = `${body?.p_user_id}:${body?.p_call_id}`;
      if (finished.has(key)) return json(200, { status: 'done', result: finished.get(key) });
      if (options.begin === 'done') return json(200, { status: 'busy' });
      return json(200, { status: 'run' });
    }
    if (url.endsWith('/rpc/mcp_finish_tool_call')) {
      finished.set(`${body?.p_user_id}:${body?.p_call_id}`, body?.p_result);
      return json(200, null);
    }
    if (url.includes('/rest/v1/households')) return json(200, [household]);
    if (url.includes('/rest/v1/freezers')) return json(200, [chest, inside]);
    if (url.includes('/rest/v1/inventory_items')) return json(200, []);
    if (url.includes('/rpc/submit_inventory_item') || url.includes('/rpc/change_inventory') || url.includes('/rpc/bulk_add_inventory') || url.includes('/rpc/move_inventory') || url.includes('/rpc/undo_inventory')) {
      return json(200, body?.p_operation_id ?? body?.p_undo_id);
    }
    return json(404, { message: `unexpected ${url}` });
  };
  const deps: Deps = { fetch, url: 'https://freezer.test', anonKey, serviceKey, sleep: async () => undefined, randomUUID: ids };
  return { deps, calls, access, refreshed, serviceKey, userId };
}

async function connect(deps: Deps, email: string, password = 'correct-password') {
  const response = await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) }), deps);
  const body = await response.json();
  return { response, body, token: String(body.token ?? '') };
}

describe('remote MCP sign-in', () => {
  it('describes the connect address without advertising OAuth or a shared key', async () => {
    const { deps, serviceKey } = backend();
    const response = await handle(new Request('http://internal.supabase.co/freezer-mcp/mcp'), deps);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.mcp).toBe('https://freezer.test/functions/v1/freezer-mcp/mcp');
    expect(body.connect).toBe('https://freezer.test/functions/v1/freezer-mcp/connect');
    expect(JSON.stringify(body)).not.toContain(serviceKey);
    expect(JSON.stringify(body).toLowerCase()).not.toContain('oauth');
    const page = await handle(new Request('http://internal.supabase.co/freezer-mcp/connect'), deps);
    const text = await page.text();
    expect(page.headers.get('content-type')).toContain('text/plain');
    expect(text).toContain('https://freezer.test/functions/v1/freezer-mcp/mcp');
    expect(text).toContain('YOUR_PASSWORD');
    expect(text).not.toContain(serviceKey);
  });

  it('rejects a tool call with no token and a service-role token', async () => {
    const { deps, calls } = backend();
    const missing = await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), deps);
    expect(missing.status).toBe(401);
    expect(JSON.stringify(await missing.json())).not.toContain('oauth-protected-resource');
    expect(calls).toEqual([]);
    const service = await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token({ role: 'service_role', sub: 'root' })}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }), deps);
    expect(service.status).toBe(401);
    expect(calls.some(call => call.url.includes('/rest/v1/inventory'))).toBe(false);
  });

  it('gives each person a token that calls inventory as that person', async () => {
    const ryan = backend({ userId: 'user-ryan' });
    const wife = backend({ userId: 'user-wife' });
    const ryanSign = await connect(ryan.deps, 'ryan@example.com');
    const wifeSign = await connect(wife.deps, 'wife@example.com');
    expect(ryanSign.body.authorization).toBe(`Bearer ${ryanSign.token}`);
    expect(ryanSign.body.mcp).toBe('https://freezer.test/functions/v1/freezer-mcp/mcp');
    expect(JSON.stringify(ryanSign.body)).not.toContain('correct-password');
    expect(wifeSign.token.startsWith('fzr_')).toBe(true);
    expect(ryanSign.token).not.toBe(wifeSign.token);
    ryan.calls.length = 0;
    const listed = await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ryanSign.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add_items', arguments: { freezer: 'chest', name: 'Peas', quantity: 1 } } }) }), ryan.deps);
    expect(listed.status).toBe(200);
    const inventoryCall = ryan.calls.find(call => call.url.includes('/rpc/submit_inventory_item'));
    expect(inventoryCall?.authorization).toBe(`Bearer ${ryan.access}`);
    expect(inventoryCall?.authorization).not.toContain(ryan.serviceKey);
    const wifeCall = await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wifeSign.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) }), wife.deps);
    const tools = await wifeCall.json();
    expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toContain('apply_inventory');
    expect(wife.calls.some(call => call.authorization.includes(ryan.access))).toBe(false);
  });

  it('does not try the password when sign-in attempts are exhausted', async () => {
    const { deps, calls } = backend({ password: 'limited' });
    const response = await connect(deps, 'ryan@example.com', 'limited');
    expect(response.response.status).toBe(429);
    expect(calls.some(call => call.url.includes('grant_type=password'))).toBe(false);
  });

  it('refreshes the signed-in session and then uses the new user token', async () => {
    const { deps, calls, refreshed, serviceKey } = backend({ begin: 'refresh' });
    const sign = await connect(deps, 'ryan@example.com');
    calls.length = 0;
    await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_freezers', arguments: {} } }) }), deps);
    expect(calls.some(call => call.url.includes('grant_type=refresh_token') && call.body?.refresh_token === 'refresh-secret')).toBe(true);
    const read = calls.find(call => call.url.includes('/rest/v1/households'));
    expect(read?.authorization).toBe(`Bearer ${refreshed}`);
    expect(read?.authorization).not.toContain(serviceKey);
  });

  it('replays a finished tool call instead of saving twice', async () => {
    const { deps, calls } = backend();
    const sign = await connect(deps, 'ryan@example.com');
    const request = () => new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'add_items', arguments: { freezer: 'chest', name: 'Peas', quantity: 1 }, _meta: { 'gen_ai.tool.call.id': 'call-123.abc' } } }) });
    await handle(request(), deps);
    const writes = () => calls.filter(call => call.url.includes('/rpc/submit_inventory_item')).length;
    expect(writes()).toBe(1);
    await handle(request(), deps);
    expect(writes()).toBe(1);
  });

  it('stops when a connection stays busy', async () => {
    const { deps, calls } = backend({ begin: 'busy' });
    const sign = await connect(deps, 'ryan@example.com');
    calls.length = 0;
    const response = await handle(new Request('https://freezer.test/functions/v1/freezer-mcp/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sign.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }) }), deps);
    expect(response.status).toBe(503);
    expect(calls.some(call => call.url.includes('/rest/v1/households'))).toBe(false);
  });
});
