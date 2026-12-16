import { matchesInventory } from './search.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GENERIC_FREEZER_WORDS = new Set(['freezer', 'freezers', 'the', 'a', 'my', 'our']);
const MAX_QUANTITY = 2147483647;

export class InventoryError extends Error {
  readonly unconfirmed: boolean;
  constructor(message: string, unconfirmed = false) {
    super(message);
    this.name = 'InventoryError';
    this.unconfirmed = unconfirmed;
  }
}

export type Household = { id: string; name: string };
export type Freezer = { id: string; name: string; is_default: boolean };
export type StockItem = {
  id: string;
  name: string;
  normalized_name: string;
  quantity: number;
  freezer_id: string;
  updated_at: string;
  tags: string[];
  synonyms: string[];
};
export type RecentOperation = {
  id: string;
  kind: string;
  undo_of: string | null;
  created_at: string;
  actor_id: string;
  request: unknown;
};
export type Spelling = { status: string; original_name: string; corrected_name: string | null };

export interface InventoryApi {
  userId: string;
  households(): Promise<Household[]>;
  freezers(householdId: string): Promise<Freezer[]>;
  items(householdId: string): Promise<StockItem[]>;
  recent(householdId: string): Promise<RecentOperation[]>;
  spelling(operationId: string): Promise<Spelling | null>;
  rpc(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export type ToolResult = { text: string; structured: unknown; isError: boolean; cache: boolean };

type Step =
  | { kind: 'add'; freezer: Freezer; name: string; quantity: number }
  | { kind: 'bulk-add'; freezer: Freezer; items: { name: string; quantity: number }[] }
  | { kind: 'remove'; freezer: Freezer; item: StockItem; quantity: number }
  | { kind: 'set'; freezer: Freezer; item: StockItem; from: number; quantity: number }
  | { kind: 'move'; item: StockItem; from: Freezer; to: Freezer; quantity: number }
  | { kind: 'undo'; operationId: string; label: string }
  | { kind: 'noop'; text: string };

const householdProperty = { type: 'string', description: 'Household name. Omit when the signed-in person belongs to one household.' };
const freezerProperty = { type: 'string', description: 'Freezer name, such as "Chest Freez" or "Inside Freezer". Required for an add when the household has more than one freezer.' };
const itemProperties = {
  name: { type: 'string', description: 'Food name. Matching ignores case and extra spaces.' },
  quantity: { description: 'Whole packages. Defaults to 1. Use "all" when removing or moving everything in stock.', anyOf: [{ type: 'integer' }, { type: 'string' }] },
};

export const inventoryTools = [
  {
    name: 'list_freezers',
    description: 'List the household freezers and how much is in stock in each. Read-only.',
    inputSchema: { type: 'object', properties: { household: householdProperty }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_inventory',
    description: 'List or search foods. Searches names, tags, and synonyms the same way as the phone app. Omitting the freezer lists every freezer. Zero quantities are hidden unless include_zero is true; a search still mentions a zero match.',
    inputSchema: {
      type: 'object',
      properties: {
        household: householdProperty,
        freezer: { type: 'string', description: 'Optional freezer name. Omit to search every freezer.' },
        query: { type: 'string', description: 'Words to find. Omit to list everything in stock.' },
        include_zero: { type: 'boolean', description: 'Include foods whose quantity is zero.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_recent_changes',
    description: 'List the signed-in person\'s recent inventory changes and whether each is already undone. Read-only. Use an operation id with undo or apply_inventory.',
    inputSchema: { type: 'object', properties: { household: householdProperty, limit: { type: 'integer' } }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'add_items',
    description: 'Add foods. One food uses the phone app\'s submit path, including its spelling check. Several foods in one freezer are saved together with bulk_add_inventory so one Undo reverses that batch. If the household has more than one freezer and freezer is omitted, nothing is saved.',
    inputSchema: {
      type: 'object',
      properties: { household: householdProperty, freezer: freezerProperty, items: { type: 'array', items: { type: 'object', properties: itemProperties, required: ['name'] } }, name: { type: 'string' }, quantity: itemProperties.quantity },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'remove_items',
    description: 'Remove or decrement foods through change_inventory. Nothing is deleted at zero. If freezer is omitted and that food is in stock in more than one freezer, nothing is removed.',
    inputSchema: {
      type: 'object',
      properties: { household: householdProperty, freezer: freezerProperty, items: { type: 'array', items: { type: 'object', properties: itemProperties, required: ['name'] } }, name: { type: 'string' }, quantity: itemProperties.quantity },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'set_quantity',
    description: 'Set an in-stock food to an exact whole quantity, including zero. The change is a delta through change_inventory. If the count changes before the result can be confirmed, that delta is undone and the quantity is left unchanged by this call.',
    inputSchema: {
      type: 'object',
      properties: {
        household: householdProperty,
        freezer: freezerProperty,
        items: { type: 'array', items: { type: 'object', properties: { name: itemProperties.name, quantity: { type: 'integer' } }, required: ['name', 'quantity'] } },
        name: { type: 'string' },
        quantity: { type: 'integer' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'move_items',
    description: 'Move a quantity of a food from one freezer to another through move_inventory. Destination stock with the same name is combined. Quantity defaults to 1, not the whole amount. Say which freezer is the destination when there is more than one.',
    inputSchema: {
      type: 'object',
      properties: {
        household: householdProperty,
        from_freezer: { type: 'string' },
        to_freezer: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: { ...itemProperties, from_freezer: { type: 'string' }, to_freezer: { type: 'string' } }, required: ['name'] } },
        name: { type: 'string' },
        quantity: itemProperties.quantity,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'undo',
    description: 'Undo one of the signed-in person\'s own inventory changes through undo_inventory. Pass operation_id, or omit it to undo their latest change that is not already undone. Undo of someone else\'s change is rejected. Undo of an undo is not supported.',
    inputSchema: { type: 'object', properties: { household: householdProperty, operation_id: { type: 'string' }, operation_ids: { type: 'array', items: { type: 'string' } } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'apply_inventory',
    description: 'Apply several adds, removals, exact quantity changes, moves, and undos from one message, in order. The whole list is checked first. If any part is ambiguous or invalid, nothing is saved. Otherwise each part is saved with the same inventory operations as the phone app. A later failure does not roll back an earlier confirmed save; the result says what was saved.',
    inputSchema: {
      type: 'object',
      properties: {
        household: householdProperty,
        changes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['add', 'remove', 'set', 'move', 'undo'] },
              name: { type: 'string' },
              quantity: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
              freezer: { type: 'string' },
              from_freezer: { type: 'string' },
              to_freezer: { type: 'string' },
              operation_id: { type: 'string' },
            },
            required: ['action'],
          },
        },
      },
      required: ['changes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];

const WRITE_TOOLS = new Set(['add_items', 'remove_items', 'set_quantity', 'move_items', 'undo', 'apply_inventory']);
export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.has(name);
}

export function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function cleanInput(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function resolveFreezer(freezers: Freezer[], requested: string | undefined, requirement: 'required' | 'optional'):
  { ok: true; freezer: Freezer | null } | { ok: false; error: string } {
  const names = freezers.map(freezer => freezer.name).join(', ') || 'none yet';
  const named = requested?.trim();
  if (!named) {
    if (requirement === 'optional') return { ok: true, freezer: null };
    if (freezers.length === 1) return { ok: true, freezer: freezers[0] };
    return { ok: false, error: freezers.length ? `Say which freezer: ${names}. Nothing was changed.` : 'This household has no freezers yet. Nothing was changed.' };
  }
  const norm = normalizeName(named);
  const exact = freezers.filter(freezer => normalizeName(freezer.name) === norm);
  const words = norm.split(' ').filter(word => word && !GENERIC_FREEZER_WORDS.has(word));
  const matches = exact.length ? exact : words.length ? freezers.filter(freezer => words.every(word => normalizeName(freezer.name).includes(word))) : [];
  if (matches.length === 1) return { ok: true, freezer: matches[0] };
  if (!matches.length) return { ok: false, error: `No freezer matches "${named}". Freezers: ${names}.${requirement === 'required' ? ' Nothing was changed.' : ''}` };
  return { ok: false, error: `"${named}" matches more than one freezer (${matches.map(freezer => freezer.name).join(', ')}). Use the full name.${requirement === 'required' ? ' Nothing was changed.' : ''}` };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function itemRecords(args: Record<string, unknown>): Record<string, unknown>[] | { error: string } {
  if (Array.isArray(args.items)) {
    if (!args.items.length) return { error: 'Provide at least one item. Nothing was changed.' };
    if (args.items.length > 100) return { error: 'Ask for at most 100 items at a time. Nothing was changed.' };
    const items = args.items.map(record);
    if (items.some(item => !item)) return { error: 'Each item needs a name. Nothing was changed.' };
    return items as Record<string, unknown>[];
  }
  if (typeof args.name === 'string') return [args];
  return { error: 'Provide a food name. Nothing was changed.' };
}

function readQuantity(value: unknown, mode: 'add' | 'delta' | 'set', available?: number): { ok: true; quantity: number } | { ok: false; error: string } {
  if (mode !== 'set' && (value === undefined || value === null || value === '')) {
    return { ok: true, quantity: 1 };
  }
  if (mode === 'delta' && (value === 'all' || value === 'All')) {
    if (!available || available < 1) return { ok: false, error: 'There is none in stock to take. Nothing was changed.' };
    return { ok: true, quantity: available };
  }
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isInteger(numeric)) return { ok: false, error: 'Use a whole number of packages. Nothing was changed.' };
  const min = mode === 'set' ? 0 : 1;
  if (numeric < min || numeric > MAX_QUANTITY) return { ok: false, error: `Use a quantity from ${min} to ${MAX_QUANTITY}. Nothing was changed.` };
  if (available !== undefined && mode === 'delta' && numeric > available) {
    return { ok: false, error: `Only ${available} in stock. Nothing was changed.` };
  }
  return { ok: true, quantity: numeric };
}

function foodName(value: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof value !== 'string') return { ok: false, error: 'Each food needs a name. Nothing was changed.' };
  const name = cleanInput(value);
  if (name.length < 1 || name.length > 200) return { ok: false, error: 'Use a food name of 1 to 200 characters. Nothing was changed.' };
  return { ok: true, name };
}

async function loadHousehold(api: InventoryApi, args: Record<string, unknown>): Promise<{ ok: true; household: Household; freezers: Freezer[]; items: StockItem[] } | { ok: false; error: string }> {
  const households = await api.households();
  if (!households.length) return { ok: false, error: 'This account is not in a household yet. Create or join one in the freezer app, then try again.' };
  const requested = typeof args.household === 'string' ? args.household.trim() : '';
  let household: Household | undefined;
  if (!requested) {
    if (households.length !== 1) return { ok: false, error: `This account is in more than one household. Say which one: ${households.map(entry => entry.name).join(', ')}.` };
    household = households[0];
  } else {
    const norm = normalizeName(requested);
    const matches = households.filter(entry => entry.id === requested || normalizeName(entry.name) === norm || normalizeName(entry.name).includes(norm));
    if (matches.length !== 1) return { ok: false, error: `No single household matches "${requested}". Households: ${households.map(entry => entry.name).join(', ')}.` };
    household = matches[0];
  }
  const [freezers, items] = await Promise.all([api.freezers(household.id), api.items(household.id)]);
  return { ok: true, household, freezers, items };
}

function freezerById(freezers: Freezer[], id: string): Freezer | undefined {
  return freezers.find(freezer => freezer.id === id);
}

function stock(items: StockItem[], name: string, freezerId?: string): StockItem[] {
  const norm = normalizeName(name);
  return items.filter(item => item.normalized_name === norm && item.quantity > 0 && (!freezerId || item.freezer_id === freezerId));
}

function locate(items: StockItem[], freezers: Freezer[], name: string, requested: string | undefined): { ok: true; item: StockItem; freezer: Freezer } | { ok: false; error: string } {
  const food = foodName(name);
  if (!food.ok) return food;
  if (requested?.trim()) {
    const resolved = resolveFreezer(freezers, requested, 'required');
    if (!resolved.ok || !resolved.freezer) return resolved.ok ? { ok: false, error: 'Say which freezer. Nothing was changed.' } : resolved;
    const found = stock(items, food.name, resolved.freezer.id);
    if (found.length !== 1) return { ok: false, error: `${food.name} is not in stock in ${resolved.freezer.name}. Nothing was changed.` };
    return { ok: true, item: found[0], freezer: resolved.freezer };
  }
  const found = stock(items, food.name);
  if (found.length === 1) {
    const freezer = freezerById(freezers, found[0].freezer_id);
    if (!freezer) return { ok: false, error: `${found[0].name} is not in a known freezer. Nothing was changed.` };
    return { ok: true, item: found[0], freezer };
  }
  if (!found.length) return { ok: false, error: `No "${food.name}" is in stock. Nothing was changed.` };
  const places = found.map(item => `${freezerById(freezers, item.freezer_id)?.name ?? 'a freezer'} (${item.quantity})`).join(', ');
  return { ok: false, error: `${found[0].name} is in more than one freezer: ${places}. Say which freezer. Nothing was changed.` };
}

type Change = { action: 'add' | 'remove' | 'set' | 'move' | 'undo'; name?: string; quantity?: unknown; freezer?: string; from_freezer?: string; to_freezer?: string; operation_id?: string };

function asChanges(tool: string, args: Record<string, unknown>): Change[] | { error: string } {
  if (tool === 'apply_inventory') {
    const source = Array.isArray(args.changes) ? args.changes : args.action ? [args] : null;
    if (!source?.length) return { error: 'Provide at least one change. Nothing was changed.' };
    if (source.length > 40) return { error: 'Ask for at most 40 changes at once. Nothing was changed.' };
    const changes: Change[] = [];
    for (const entry of source) {
      const row = record(entry);
      if (!row || typeof row.action !== 'string') return { error: 'Each change needs an action. Nothing was changed.' };
      const action = ({ add: 'add', remove: 'remove', set: 'set', move: 'move', undo: 'undo' } as Record<string, Change['action']>)[row.action];
      if (!action) return { error: `Unknown action "${row.action}". Use add, remove, set, move, or undo. Nothing was changed.` };
      changes.push({
        action,
        name: typeof row.name === 'string' ? row.name : undefined,
        quantity: row.quantity,
        freezer: typeof row.freezer === 'string' ? row.freezer : undefined,
        from_freezer: typeof row.from_freezer === 'string' ? row.from_freezer : undefined,
        to_freezer: typeof row.to_freezer === 'string' ? row.to_freezer : undefined,
        operation_id: typeof row.operation_id === 'string' ? row.operation_id : undefined,
      });
    }
    return changes;
  }
  if (tool === 'undo') {
    const ids = Array.isArray(args.operation_ids) ? args.operation_ids.filter((id): id is string => typeof id === 'string') : [];
    if (typeof args.operation_id === 'string') ids.unshift(args.operation_id);
    if (!ids.length) return [{ action: 'undo' }];
    if (ids.length > 20) return { error: 'Undo at most 20 changes at once. Nothing was changed.' };
    return ids.map(operation_id => ({ action: 'undo' as const, operation_id }));
  }
  const action = ({ add_items: 'add', remove_items: 'remove', set_quantity: 'set', move_items: 'move' } as Record<string, Change['action']>)[tool];
  const items = itemRecords(args);
  if ('error' in items) return items;
  return items.map(item => ({
    action,
    name: typeof item.name === 'string' ? item.name : undefined,
    quantity: item.quantity ?? args.quantity,
    freezer: typeof item.freezer === 'string' ? item.freezer : typeof args.freezer === 'string' ? args.freezer : undefined,
    from_freezer: typeof item.from_freezer === 'string' ? item.from_freezer : typeof args.from_freezer === 'string' ? args.from_freezer : undefined,
    to_freezer: typeof item.to_freezer === 'string' ? item.to_freezer : typeof args.to_freezer === 'string' ? args.to_freezer : undefined,
  }));
}

function plan(changes: Change[], freezers: Freezer[], items: StockItem[], recent: RecentOperation[], userId: string): Step[] | { error: string } {
  const steps: Step[] = [];
  const quantities = new Map(items.map(item => [item.id, item.quantity]));
  const undone = new Set(recent.filter(operation => operation.undo_of).map(operation => operation.undo_of as string));
  const withPlannedQuantity = (item: StockItem): StockItem => ({ ...item, quantity: quantities.get(item.id) ?? item.quantity });
  for (const change of changes) {
    if (change.action === 'undo') {
      let operationId = change.operation_id?.trim();
      if (operationId && !UUID.test(operationId)) return { error: 'An undo needs the operation id returned by the earlier save. Nothing was changed.' };
      if (!operationId) {
        const latest = recent.find(operation => operation.actor_id === userId && operation.kind === 'change' && !undone.has(operation.id) && !steps.some(step => step.kind === 'undo' && step.operationId === operation.id));
        if (!latest) return { error: 'There is no recent change of yours to undo.' };
        operationId = latest.id;
      }
      undone.add(operationId);
      steps.push({ kind: 'undo', operationId, label: change.operation_id ? 'that change' : 'your latest change' });
      continue;
    }
    if (change.action === 'add') {
      const food = foodName(change.name);
      if (!food.ok) return food;
      const resolved = requiredFreezer(resolveFreezer(freezers, change.freezer, 'required'), 'Say which freezer. Nothing was changed.');
      if ('error' in resolved) return resolved;
      const quantity = readQuantity(change.quantity, 'add');
      if (!quantity.ok) return quantity;
      steps.push({ kind: 'add', freezer: resolved, name: food.name, quantity: quantity.quantity });
      continue;
    }
    const located = locate(items.map(withPlannedQuantity), freezers, change.name ?? '', change.action === 'move' ? change.from_freezer ?? change.freezer : change.freezer);
    if (!located.ok) return located;
    if (change.action === 'set') {
      const quantity = readQuantity(change.quantity, 'set');
      if (!quantity.ok) return quantity;
      if (quantity.quantity === located.item.quantity) {
        steps.push({ kind: 'noop', text: `${located.item.name} in ${located.freezer.name} is already ${quantity.quantity}.` });
      } else {
        steps.push({ kind: 'set', freezer: located.freezer, item: located.item, from: located.item.quantity, quantity: quantity.quantity });
        quantities.set(located.item.id, quantity.quantity);
      }
      continue;
    }
    const amount = readQuantity(change.quantity, 'delta', located.item.quantity);
    if (!amount.ok) return amount;
    if (change.action === 'remove') {
      steps.push({ kind: 'remove', freezer: located.freezer, item: located.item, quantity: amount.quantity });
      quantities.set(located.item.id, located.item.quantity - amount.quantity);
      continue;
    }
    const destination = requiredFreezer(resolveFreezer(freezers, change.to_freezer, 'required'), 'Say which freezer to move into. Nothing was changed.');
    if ('error' in destination) return destination;
    if (destination.id === located.freezer.id) return { error: `${located.item.name} is already in ${located.freezer.name}. Choose a different freezer. Nothing was changed.` };
    steps.push({ kind: 'move', item: located.item, from: located.freezer, to: destination, quantity: amount.quantity });
    quantities.set(located.item.id, located.item.quantity - amount.quantity);
    const destinationItem = items.find(item => item.freezer_id === destination.id && item.normalized_name === located.item.normalized_name);
    if (destinationItem) quantities.set(destinationItem.id, (quantities.get(destinationItem.id) ?? destinationItem.quantity) + amount.quantity);
  }
  return collapseAdds(steps);
}

function requiredFreezer(result: { ok: true; freezer: Freezer | null } | { ok: false; error: string }, missing: string): Freezer | { error: string } {
  if (!result.ok) return result;
  return result.freezer ?? { error: missing };
}

function collapseAdds(steps: Step[]): Step[] {
  const collapsed: Step[] = [];
  for (const step of steps) {
    const previous = collapsed[collapsed.length - 1];
    if (step.kind === 'add' && previous?.kind === 'bulk-add' && previous.freezer.id === step.freezer.id && previous.items.length < 100) {
      previous.items.push({ name: step.name, quantity: step.quantity });
      continue;
    }
    if (step.kind === 'add' && previous?.kind === 'add' && previous.freezer.id === step.freezer.id) {
      collapsed[collapsed.length - 1] = { kind: 'bulk-add', freezer: step.freezer, items: [{ name: previous.name, quantity: previous.quantity }, { name: step.name, quantity: step.quantity }] };
      continue;
    }
    collapsed.push(step);
  }
  return collapsed;
}

function operationId(value: unknown, fallback: string): string {
  return typeof value === 'string' && UUID.test(value) ? value : fallback;
}

async function runStep(api: InventoryApi, householdId: string, step: Step, ids: () => string): Promise<{ text: string; operationId?: string }> {
  if (step.kind === 'noop') return { text: step.text };
  if (step.kind === 'add') {
    const id = ids();
    const saved = operationId(await api.rpc('submit_inventory_item', {
      p_household_id: householdId, p_operation_id: id, p_freezer_id: step.freezer.id, p_name: step.name, p_delta: step.quantity,
    }), id);
    const spelling = await api.spelling(saved).catch(() => null);
    const corrected = spelling?.status === 'corrected' && spelling.corrected_name ? ` Saved as ${spelling.corrected_name}.` : '';
    return { text: `Added ${step.quantity} ${step.name} to ${step.freezer.name}.${corrected}`, operationId: saved };
  }
  if (step.kind === 'bulk-add') {
    const id = ids();
    const saved = operationId(await api.rpc('bulk_add_inventory', {
      p_household_id: householdId, p_operation_id: id, p_freezer_id: step.freezer.id, p_items: step.items,
    }), id);
    const summary = step.items.map(item => `${item.quantity} ${item.name}`).join(', ');
    return { text: `Added ${summary} to ${step.freezer.name} as one batch. One undo reverses the batch.`, operationId: saved };
  }
  if (step.kind === 'remove' || step.kind === 'set') {
    const delta = step.kind === 'remove' ? -step.quantity : step.quantity - step.from;
    const id = ids();
    const saved = operationId(await api.rpc('change_inventory', {
      p_household_id: householdId, p_operation_id: id, p_delta: delta, p_item_id: step.item.id, p_freezer_id: step.freezer.id,
    }), id);
    if (step.kind === 'remove') return { text: `Removed ${step.quantity} ${step.item.name} from ${step.freezer.name}.`, operationId: saved };
    const after = (await api.items(householdId)).find(item => item.id === step.item.id);
    if (after?.quantity === step.quantity) return { text: `Set ${step.item.name} in ${step.freezer.name} from ${step.from} to ${step.quantity}.`, operationId: saved };
    try {
      await api.rpc('undo_inventory', { p_household_id: householdId, p_operation_id: saved, p_undo_id: ids() });
    } catch {
      throw new InventoryError(`Tried to set ${step.item.name} in ${step.freezer.name} to ${step.quantity}, but the count changed at the same time and undoing that update failed. Check the freezer before trying again.`, false);
    }
    throw new InventoryError(`Tried to set ${step.item.name} in ${step.freezer.name} to ${step.quantity}, but the count changed at the same time, so that update was undone. Other changes were kept.`, false);
  }
  if (step.kind === 'move') {
    const id = ids();
    const saved = operationId(await api.rpc('move_inventory', {
      p_household_id: householdId, p_operation_id: id, p_item_id: step.item.id, p_to_freezer_id: step.to.id, p_quantity: step.quantity,
    }), id);
    return { text: `Moved ${step.quantity} ${step.item.name} from ${step.from.name} to ${step.to.name}.`, operationId: saved };
  }
  const id = ids();
  const saved = operationId(await api.rpc('undo_inventory', { p_household_id: householdId, p_operation_id: step.operationId, p_undo_id: id }), id);
  return { text: `Undid ${step.label}.`, operationId: saved };
}

function summarize(operation: RecentOperation, items: StockItem[], freezers: Freezer[]): string {
  const request = record(operation.request);
  if (!request) return 'Inventory change';
  if (Array.isArray(request.bulk_items)) {
    const foods = request.bulk_items.map(entry => {
      const row = record(entry);
      return row ? `${row.quantity} ${row.name}` : '';
    }).filter(Boolean).join(', ');
    return `Added ${foods}`;
  }
  if (typeof request.move_item_id === 'string') {
    const item = items.find(entry => entry.id === request.move_item_id);
    const destination = freezers.find(freezer => freezer.id === request.to_freezer_id);
    return `Moved ${request.quantity ?? ''} ${item?.name ?? 'an item'}${destination ? ` to ${destination.name}` : ''}`.replace(/\s+/g, ' ');
  }
  const item = typeof request.item_id === 'string' ? items.find(entry => entry.id === request.item_id) : undefined;
  const name = typeof request.name === 'string' && request.name ? request.name : item?.name;
  const delta = Number(request.delta);
  if (name && Number.isInteger(delta) && delta !== 0) return `${delta < 0 ? 'Removed' : 'Added'} ${Math.abs(delta)} ${name}`;
  return 'Inventory change';
}

function refusal(text: string, cache = true): ToolResult {
  return { text, structured: { ok: false, error: text }, isError: true, cache };
}

export async function performInventory(api: InventoryApi, tool: string, raw: unknown, ids: () => string): Promise<ToolResult> {
  const args = record(raw) ?? {};
  let loaded: Awaited<ReturnType<typeof loadHousehold>>;
  try {
    loaded = await loadHousehold(api, args);
  } catch (error) {
    const unconfirmed = !(error instanceof InventoryError) || error.unconfirmed;
    return refusal(error instanceof Error ? error.message : 'Could not read the freezer.', !unconfirmed);
  }
  if (!loaded.ok) return refusal(loaded.error);
  const { household, freezers, items } = loaded;

  if (tool === 'list_freezers') {
    const lines = freezers.map(freezer => {
      const contents = items.filter(item => item.freezer_id === freezer.id && item.quantity > 0);
      const packages = contents.reduce((sum, item) => sum + item.quantity, 0);
      return `${freezer.name}: ${contents.length} foods, ${packages} packages`;
    });
    const text = lines.length ? lines.join('\n') : `${household.name} has no freezers yet.`;
    return { text, structured: { household, freezers: freezers.map(freezer => ({ ...freezer, foods: items.filter(item => item.freezer_id === freezer.id && item.quantity > 0).length })) }, isError: false, cache: true };
  }

  if (tool === 'list_inventory') {
    const resolved = resolveFreezer(freezers, typeof args.freezer === 'string' ? args.freezer : undefined, 'optional');
    if (!resolved.ok) return refusal(resolved.error);
    const query = typeof args.query === 'string' ? args.query : '';
    const scoped = resolved.freezer ? items.filter(item => item.freezer_id === resolved.freezer!.id) : items;
    const matched = query.trim() ? scoped.filter(item => matchesInventory(item, query)) : scoped;
    const includeZero = args.include_zero === true;
    const visible = (includeZero ? matched : matched.filter(item => item.quantity > 0)).slice(0, 200);
    const hidden = includeZero || query.trim() ? [] : [];
    const zeroMatches = !includeZero && query.trim() ? matched.filter(item => item.quantity === 0) : hidden;
    const lines = visible.map(item => `${item.name}: ${item.quantity} in ${freezerById(freezers, item.freezer_id)?.name ?? 'freezer'}`);
    const zeroLine = zeroMatches.length ? `\nSaved at zero: ${zeroMatches.slice(0, 20).map(item => `${item.name} (${freezerById(freezers, item.freezer_id)?.name ?? 'freezer'})`).join(', ')}.` : '';
    const text = (lines.length ? lines.join('\n') : 'Nothing in stock matches.') + zeroLine;
    return { text, structured: { household, items: visible.map(item => ({ ...item, freezer_name: freezerById(freezers, item.freezer_id)?.name ?? null })), zero: zeroMatches.map(item => item.name) }, isError: false, cache: true };
  }

  if (tool === 'list_recent_changes') {
    const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 20) : 10;
    let recent: RecentOperation[];
    try { recent = await api.recent(household.id); } catch (error) {
      return refusal(error instanceof Error ? error.message : 'Could not read recent changes.', false);
    }
    const undone = new Set(recent.filter(operation => operation.undo_of).map(operation => operation.undo_of));
    const mine = recent.filter(operation => operation.actor_id === api.userId && operation.kind === 'change').slice(0, limit);
    const rows = mine.map(operation => ({ operation_id: operation.id, undone: undone.has(operation.id), summary: summarize(operation, items, freezers), created_at: operation.created_at }));
    const text = rows.length ? rows.map(row => `${row.undone ? 'Undone' : 'Open'} — ${row.summary} (${row.operation_id})`).join('\n') : 'You have no recent inventory changes.';
    return { text, structured: { household, changes: rows }, isError: false, cache: true };
  }

  if (!isWriteTool(tool)) return refusal(`Unknown tool "${tool}".`);
  const changes = asChanges(tool, args);
  if ('error' in changes) return refusal(changes.error);
  let recent: RecentOperation[] = [];
  if (changes.some(change => change.action === 'undo')) {
    try { recent = await api.recent(household.id); } catch (error) {
      return refusal(error instanceof Error ? error.message : 'Could not read changes to undo.', false);
    }
  }
  const steps = plan(changes, freezers, items, recent, api.userId);
  if ('error' in steps) return refusal(steps.error);

  const results: { ok: boolean; text: string; operation_id?: string }[] = [];
  let cache = true;
  for (const step of steps) {
    try {
      const done = await runStep(api, household.id, step, ids);
      results.push({ ok: true, text: done.text, operation_id: done.operationId });
    } catch (error) {
      const unconfirmed = !(error instanceof InventoryError) || error.unconfirmed;
      const text = error instanceof Error ? error.message : 'The freezer request failed.';
      results.push({ ok: false, text });
      if (unconfirmed) cache = false;
      break;
    }
  }
  const failed = results.some(result => !result.ok);
  const saved = results.filter(result => result.operation_id).map(result => result.operation_id);
  const text = results.map(result => result.text).join('\n') + (saved.length ? `\nUndo ids: ${saved.join(', ')}` : '');
  return { text, structured: { household: { id: household.id, name: household.name }, results }, isError: failed, cache };
}
