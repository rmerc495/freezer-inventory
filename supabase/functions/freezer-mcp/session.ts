export type Deps = {
  fetch: typeof fetch;
  url: string;
  anonKey: string;
  serviceKey: string;
  now?: () => Date;
  randomUUID?: () => string;
  randomBytes?: (size: number) => Uint8Array;
  sleep?: (ms: number) => Promise<void>;
};

export class AuthError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

export type Actor = { accessToken: string; userId: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  const pad = (4 - (value.length % 4)) % 4;
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat(pad));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sessionKey(serviceKey: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(serviceKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('freezer-mcp-session-v1'), info: encoder.encode('session') },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSecret(secret: string, serviceKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sessionKey(serviceKey), encoder.encode(secret)));
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return bytesToBase64Url(packed);
}

export async function decryptSecret(packed: string, serviceKey: string): Promise<string> {
  const bytes = base64UrlToBytes(packed);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await sessionKey(serviceKey), bytes.slice(12));
  return decoder.decode(plain);
}

function payload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(decoder.decode(base64UrlToBytes(part)));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function assertUserToken(token: string, expectedUserId?: string): string {
  const claims = payload(token);
  if (!claims || claims.role !== 'authenticated' || typeof claims.sub !== 'string') {
    throw new AuthError('This connection is not a freezer account. Sign in again.', 401);
  }
  if (expectedUserId && claims.sub !== expectedUserId) {
    throw new AuthError('This connection does not match the signed-in account. Sign in again.', 401);
  }
  return claims.sub;
}

async function serviceRpc(deps: Deps, name: string, args: Record<string, unknown>): Promise<unknown> {
  let response: Response;
  try {
    response = await deps.fetch(`${deps.url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: deps.serviceKey, Authorization: `Bearer ${deps.serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new AuthError('The freezer connection service could not be reached.', 503);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new AuthError('The freezer connection service is not ready.', response.status === 404 ? 503 : 502);
  return body;
}

function expiry(deps: Deps, expiresIn: unknown): string {
  const seconds = Math.min(Math.max(Number(expiresIn) || 3600, 60), 604800);
  return new Date((deps.now ?? (() => new Date()))().getTime() + seconds * 1000).toISOString();
}

async function authToken(deps: Deps, grant: 'password' | 'refresh_token', fields: Record<string, string>): Promise<{ access_token: string; refresh_token: string; expires_in: number; user?: { id?: string; email_confirmed_at?: string; confirmed_at?: string } }> {
  let response: Response;
  try {
    response = await deps.fetch(`${deps.url}/auth/v1/token?grant_type=${grant}`, {
      method: 'POST',
      headers: { apikey: deps.anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new AuthError('The freezer sign-in service could not be reached. Try again in a minute.', 503);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.access_token || !body?.refresh_token) {
    throw new AuthError(grant === 'password' ? 'Email or password is incorrect.' : 'This connection expired. Sign in again at the connect address.', grant === 'password' ? 401 : 401);
  }
  return body;
}

export async function createConnection(deps: Deps, email: string, password: string, revokeOthers: boolean): Promise<string> {
  const normalized = email.trim().toLowerCase();
  if (normalized.length > 254 || password.length < 1 || password.length > 200) throw new AuthError('Enter the email and password for your freezer account.', 400);
  const allowed = await serviceRpc(deps, 'mcp_note_sign_in', { p_email_hash: await sha256Hex(normalized) });
  if (allowed !== true) throw new AuthError('Too many sign-in attempts. Wait 15 minutes and try again.', 429);
  const session = await authToken(deps, 'password', { email: normalized, password });
  const userId = assertUserToken(session.access_token);
  if (!session.user?.email_confirmed_at && !session.user?.confirmed_at) {
    throw new AuthError('Confirm your email in the freezer app before connecting.', 403);
  }
  if (session.user?.id && session.user.id !== userId) throw new AuthError('Sign-in did not match the freezer account.', 401);
  const tokenBytes = deps.randomBytes?.(32) ?? crypto.getRandomValues(new Uint8Array(32));
  const token = `fzr_${bytesToBase64Url(tokenBytes)}`;
  await serviceRpc(deps, 'mcp_save_connection', {
    p_token_hash: await sha256Hex(token),
    p_user_id: userId,
    p_refresh_ciphertext: await encryptSecret(session.refresh_token, deps.serviceKey),
    p_access_ciphertext: await encryptSecret(session.access_token, deps.serviceKey),
    p_access_expires_at: expiry(deps, session.expires_in),
    p_revoke_others: revokeOthers,
  });
  return token;
}

export async function resolveActor(deps: Deps, token: string): Promise<Actor> {
  if (token.startsWith('fzr_')) return resolveConnection(deps, token);
  const claims = payload(token);
  if (!claims || claims.role !== 'authenticated') throw new AuthError('Sign in at the connect address and paste your own connection token.', 401);
  let response: Response;
  try {
    response = await deps.fetch(`${deps.url}/auth/v1/user`, {
      headers: { apikey: deps.anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new AuthError('The freezer sign-in service could not be reached.', 503);
  }
  const user = await response.json().catch(() => null);
  if (!response.ok || !user?.id) throw new AuthError('This sign-in expired. Open the connect address and create a connection token.', 401);
  const userId = assertUserToken(token, user.id);
  return { accessToken: token, userId };
}

async function resolveConnection(deps: Deps, token: string): Promise<Actor> {
  const hash = await sha256Hex(token);
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await serviceRpc(deps, 'mcp_begin_use', { p_token_hash: hash }) as { status?: string; user_id?: string; access_ciphertext?: string; refresh_ciphertext?: string };
    if (state?.status === 'missing') throw new AuthError('This connection token is not valid. Sign in again at the connect address.', 401);
    if (state?.status === 'busy') {
      if (attempt === 4) throw new AuthError('This connection is busy. Wait a moment and try again.', 503);
      await sleep(150 * (attempt + 1));
      continue;
    }
    if (state?.status === 'ready' && state.access_ciphertext && state.user_id) {
      const accessToken = await decryptSecret(state.access_ciphertext, deps.serviceKey);
      assertUserToken(accessToken, state.user_id);
      return { accessToken, userId: state.user_id };
    }
    if (state?.status === 'refresh' && state.refresh_ciphertext && state.user_id) {
      let session;
      try {
        session = await authToken(deps, 'refresh_token', { refresh_token: await decryptSecret(state.refresh_ciphertext, deps.serviceKey) });
      } catch (error) {
        await serviceRpc(deps, 'mcp_release_refresh', { p_token_hash: hash }).catch(() => undefined);
        throw error;
      }
      const userId = assertUserToken(session.access_token, state.user_id);
      try {
        await serviceRpc(deps, 'mcp_store_tokens', {
          p_token_hash: hash,
          p_refresh_ciphertext: await encryptSecret(session.refresh_token, deps.serviceKey),
          p_access_ciphertext: await encryptSecret(session.access_token, deps.serviceKey),
          p_access_expires_at: expiry(deps, session.expires_in),
        });
      } catch {
        const retry = await serviceRpc(deps, 'mcp_begin_use', { p_token_hash: hash }) as { status?: string; access_ciphertext?: string; user_id?: string };
        if (retry?.status === 'ready' && retry.access_ciphertext && retry.user_id === userId) {
          const accessToken = await decryptSecret(retry.access_ciphertext, deps.serviceKey);
          assertUserToken(accessToken, userId);
          return { accessToken, userId };
        }
        throw new AuthError('This connection could not be refreshed. Sign in again at the connect address.', 401);
      }
      return { accessToken: session.access_token, userId };
    }
    throw new AuthError('This connection could not be used. Sign in again at the connect address.', 401);
  }
  throw new AuthError('This connection is busy. Wait a moment and try again.', 503);
}
