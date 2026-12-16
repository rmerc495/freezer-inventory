import { InventoryError, type Freezer, type Household, type InventoryApi, type RecentOperation, type Spelling, type StockItem } from './inventory.ts';
import type { Deps } from './session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: string): string {
  if (!UUID.test(value)) throw new InventoryError('The account id was not valid.', false);
  return value;
}

async function read(response: Response): Promise<unknown> {
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const message = String(record.message || record.error_description || record.msg || '');
  const safe = message && message.length <= 300 && !/[<>]/.test(message) ? message : 'The freezer request was rejected.';
  const unconfirmed = response.status >= 500 || response.status === 408 || response.status === 429;
  throw new InventoryError(safe, unconfirmed);
}

export function userInventory(deps: Deps, accessToken: string, userId: string): InventoryApi {
  if (!deps.anonKey || accessToken === deps.serviceKey) {
    throw new InventoryError('Inventory cannot run with the shared server key.', false);
  }
  const headers = { apikey: deps.anonKey, Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  async function get(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await deps.fetch(`${deps.url}${path}`, { headers, signal: AbortSignal.timeout(15000) });
    } catch {
      throw new InventoryError('The freezer did not confirm this read. Try again.', true);
    }
    return read(response);
  }
  return {
    userId,
    async households(): Promise<Household[]> {
      const rows = await get('/rest/v1/households?select=id,name&order=created_at.asc');
      if (!Array.isArray(rows)) throw new InventoryError('Could not read households.', true);
      return rows.map(row => ({ id: String(row.id), name: String(row.name) }));
    },
    async freezers(householdId): Promise<Freezer[]> {
      const rows = await get(`/rest/v1/freezers?household_id=eq.${uuid(householdId)}&select=id,name,is_default&order=created_at.asc`);
      if (!Array.isArray(rows)) throw new InventoryError('Could not read freezers.', true);
      return rows.map(row => ({ id: String(row.id), name: String(row.name), is_default: Boolean(row.is_default) }));
    },
    async items(householdId): Promise<StockItem[]> {
      const rows = await get(`/rest/v1/inventory_items?household_id=eq.${uuid(householdId)}&select=id,name,normalized_name,quantity,freezer_id,updated_at,tags,synonyms&order=name.asc`);
      if (!Array.isArray(rows)) throw new InventoryError('Could not read inventory.', true);
      return rows.map(row => ({
        id: String(row.id),
        name: String(row.name),
        normalized_name: String(row.normalized_name),
        quantity: Number(row.quantity),
        freezer_id: String(row.freezer_id),
        updated_at: String(row.updated_at ?? ''),
        tags: Array.isArray(row.tags) ? row.tags.filter((tag: unknown): tag is string => typeof tag === 'string') : [],
        synonyms: Array.isArray(row.synonyms) ? row.synonyms.filter((tag: unknown): tag is string => typeof tag === 'string') : [],
      }));
    },
    async recent(householdId): Promise<RecentOperation[]> {
      const rows = await get(`/rest/v1/inventory_operations?household_id=eq.${uuid(householdId)}&actor_id=eq.${uuid(userId)}&select=id,kind,undo_of,created_at,actor_id,request&order=created_at.desc&limit=30`);
      if (!Array.isArray(rows)) throw new InventoryError('Could not read recent changes.', true);
      return rows.map(row => ({
        id: String(row.id), kind: String(row.kind), undo_of: row.undo_of ? String(row.undo_of) : null,
        created_at: String(row.created_at), actor_id: String(row.actor_id), request: row.request,
      }));
    },
    async spelling(operationId): Promise<Spelling | null> {
      const rows = await get(`/rest/v1/inventory_spelling?operation_id=eq.${uuid(operationId)}&select=status,original_name,corrected_name`);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return null;
      return { status: String(row.status), original_name: String(row.original_name), corrected_name: row.corrected_name ? String(row.corrected_name) : null };
    },
    async rpc(name, args): Promise<unknown> {
      let response: Response;
      try {
        response = await deps.fetch(`${deps.url}/rest/v1/rpc/${name}`, {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new InventoryError('The freezer did not confirm this step. It may have saved. Check the inventory before trying again.', true);
      }
      return read(response);
    },
  };
}
