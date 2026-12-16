export const SERVER_INSTRUCTIONS = `This is the shared household freezer. You are acting as the signed-in household member. Every save is recorded in their name, and only they can undo it.

Call list_freezers when you do not already know the freezer names. Do not invent a freezer and do not pick one because it looks like a default.

When the person does not name a freezer:
- Adding food changes nothing if there is more than one freezer. Ask which one, using the names from list_freezers.
- Removing, setting a quantity, or choosing the source of a move is done only when that food is in stock in exactly one freezer. The result names that freezer.
- If that food is in more than one freezer, change nothing and ask.

One spoken message often includes several adds, removals, quantity changes, and moves. Put every change, in the order it was spoken, into one apply_inventory call. The tool checks the whole request before saving. If any part is ambiguous, it changes nothing.

Quantities are whole packages. The same food name combines within a freezer. Zero quantities stay stored for later, and list_inventory hides them unless include_zero is true. set_quantity moves the count to an exact number and undoes itself if the count changes underneath the update.

Tell the person the foods, quantities, and freezer names. Operation ids are for a later undo; do not read them aloud unless asked. If a step is not confirmed, list the inventory before trying that step again.`;

export type RpcId = string | number | null;

export function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

export function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function toolCallId(params: unknown): string | null {
  if (!params || typeof params !== 'object') return null;
  const meta = (params as { _meta?: Record<string, unknown> })._meta;
  const id = meta?.['gen_ai.tool.call.id'];
  return typeof id === 'string' && /^[A-Za-z0-9._:-]{8,200}$/.test(id) ? id : null;
}
