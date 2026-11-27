// wevisync-drive: creates Drive files/folders as the ADMIN account so every file an
// editor pushes is owned by (and uses the storage of) the admin, not the editor.
// The editor's panel still uploads the bytes itself, straight to Google, into the
// admin-owned file (editors have writer access through the shared "Projects" folder).
//
// Routes (POST unless noted, JSON body):
//   GET  /health                       -> { ok } | error admin_not_connected / admin_reconnect_required
//   POST /folder  {name, parentId}     -> { id, created }   (find-or-create, admin-owned)
//   POST /file    {name, parentId}     -> { id }            (always creates a new admin-owned file)
//   POST /admin/connect {code, redirect_uri, code_verifier} -> { ok, email }  (one-time admin sign-in)
// Editor routes need header  x-google-token: <editor's Google access token>.
import { createClient } from 'npm:@supabase/supabase-js@2';

// Same "Desktop app" OAuth client the WeviSync panel ships with (public in the panel).
const CLIENT_ID = '491312886441-9o9r8t8e935covla98fnb3lu2ce0c2ec.apps.googleusercontent.com';
const CLIENT_SECRET = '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';
const ADMIN_EMAIL = 'legogames87@gmail.com';
const TEAM_FOLDER_ID = '1gu4cUxVIWQc4yc1zylfQQtom7z-86cuL'; // shared "Projects" folder
const DRIVE = 'https://www.googleapis.com/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-google-token, authorization, apikey',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

class ApiError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// fetch with retry on 429 / 5xx / network errors
async function gfetch(url: string, init: RequestInit = {}, tries = 4): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status !== 429 && res.status < 500) return res;
      last = new Error(`HTTP ${res.status}`);
    } catch (e) { last = e; }
    await sleep(Math.min(8000, 500 * 2 ** i) + Math.floor(Math.random() * 300));
  }
  throw new ApiError('drive_error', `Google Drive did not respond: ${(last as Error)?.message || last}`, 502);
}

async function driveError(res: Response, what: string): Promise<never> {
  let msg = `${what} failed: HTTP ${res.status}`;
  let reason = '';
  try {
    const b = await res.json();
    if (b?.error?.message) msg += `: ${b.error.message}`;
    reason = b?.error?.errors?.[0]?.reason || '';
  } catch { /* ignore */ }
  if (reason === 'storageQuotaExceeded') throw new ApiError('admin_storage_full', 'The admin Google Drive is full — free up space or upgrade storage.', 507);
  throw new ApiError('drive_error', msg + (reason ? ` (${reason})` : ''), 502);
}

// ---------------- admin token ----------------
let adminCache: { token: string; exp: number } | null = null;

async function adminToken(): Promise<string> {
  if (adminCache && adminCache.exp > Date.now() + 60_000) return adminCache.token;
  const { data, error } = await db.from('wevisync_admin').select('refresh_token').eq('id', 1).maybeSingle();
  if (error) throw new ApiError('server_error', 'Could not read the admin connection.', 500);
  if (!data) throw new ApiError('admin_not_connected', 'The admin has not connected Google Drive to WeviSync yet.', 503);
  const res = await gfetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: data.refresh_token, grant_type: 'refresh_token',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (body?.error === 'invalid_grant') {
      throw new ApiError('admin_reconnect_required', 'The admin Google Drive connection expired — the admin must reconnect WeviSync.', 503);
    }
    throw new ApiError('drive_error', `Admin token refresh failed: ${body?.error || res.status}`, 502);
  }
  adminCache = { token: body.access_token, exp: Date.now() + (body.expires_in || 3600) * 1000 };
  return adminCache.token;
}

// ---------------- editor auth ----------------
const editorCache = new Map<string, { email: string; exp: number }>();

async function editorEmail(req: Request): Promise<string> {
  const token = req.headers.get('x-google-token') || '';
  if (!token) throw new ApiError('not_allowed', 'Missing Google sign-in.', 401);
  const cached = editorCache.get(token);
  if (cached && cached.exp > Date.now()) return cached.email;

  // 1) The token must have been issued to the WeviSync OAuth client.
  const ti = await gfetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
  const info = await ti.json().catch(() => ({}));
  if (!ti.ok || (info.aud !== CLIENT_ID && info.azp !== CLIENT_ID)) {
    throw new ApiError('not_allowed', 'Google sign-in is invalid or expired — reconnect Google Drive in WeviSync.', 401);
  }
  // 2) The editor must have write access to the team "Projects" folder (the admin shared it with them).
  const f = await gfetch(`${DRIVE}/files/${TEAM_FOLDER_ID}?fields=id,capabilities(canAddChildren)&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } });
  const fb = await f.json().catch(() => ({}));
  if (!f.ok || !fb?.capabilities?.canAddChildren) {
    throw new ApiError('not_allowed', 'This Google account has no write access to the team Projects folder — ask the admin to share it with you.', 403);
  }
  const ab = await gfetch(`${DRIVE}/about?fields=user(emailAddress)`, { headers: { Authorization: `Bearer ${token}` } });
  const about = await ab.json().catch(() => ({}));
  const email = String(about?.user?.emailAddress || 'unknown');
  const ttl = Math.min(Number(info.expires_in || 600), 600) * 1000;
  editorCache.set(token, { email, exp: Date.now() + ttl });
  if (editorCache.size > 500) editorCache.clear();
  return email;
}

// ---------------- folder-tree guard ----------------
// Folders confirmed to be inside Projects, remembered for 5 minutes only (a folder moved
// out of Projects stops being usable quickly).
const INSIDE_TTL_MS = 5 * 60 * 1000;
const insideCache = new Map<string, number>();
const insideTeam = {
  has: (id: string) => id === TEAM_FOLDER_ID || (insideCache.get(id) || 0) > Date.now(),
  add: (id: string) => { insideCache.set(id, Date.now() + INSIDE_TTL_MS); if (insideCache.size > 5000) insideCache.clear(); },
};

async function assertInsideTeam(folderId: string, admin: string) {
  if (!folderId || typeof folderId !== 'string') throw new ApiError('bad_request', 'parentId is required.');
  if (insideTeam.has(folderId)) return;
  let id = folderId;
  const chain: string[] = [];
  for (let depth = 0; depth < 40; depth++) {
    if (insideTeam.has(id)) { chain.forEach((c) => insideTeam.add(c)); return; }
    const res = await gfetch(`${DRIVE}/files/${encodeURIComponent(id)}?fields=id,parents,mimeType,trashed&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${admin}` } });
    if (!res.ok) break;
    const f = await res.json();
    if (f.trashed || f.mimeType !== FOLDER_MIME || !f.parents?.length) break;
    chain.push(id);
    id = f.parents[0];
  }
  throw new ApiError('outside_team_folder', 'That folder is not inside the team Projects folder.', 403);
}

const q = (s: string) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

function cleanName(name: unknown): string {
  const n = String(name || '').trim();
  if (!n || n.length > 400) throw new ApiError('bad_request', 'A valid name is required.');
  return n;
}

// ---------------- routes ----------------
async function routeFolder(req: Request) {
  const who = await editorEmail(req);
  const { name, parentId } = await req.json();
  const n = cleanName(name);
  const admin = await adminToken();
  await assertInsideTeam(parentId, admin);
  const query = `mimeType='${FOLDER_MIME}' and name='${q(n)}' and '${q(parentId)}' in parents and trashed=false`;
  const s = await gfetch(`${DRIVE}/files?q=${encodeURIComponent(query)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${admin}` } });
  if (!s.ok) await driveError(s, `Searching folder "${n}"`);
  const found = (await s.json()).files?.[0];
  if (found) { insideTeam.add(found.id); return json({ id: found.id, created: false }); }
  const c = await gfetch(`${DRIVE}/files?fields=id&supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: n, mimeType: FOLDER_MIME, parents: [parentId] }),
  });
  if (!c.ok) await driveError(c, `Creating folder "${n}"`);
  const id = (await c.json()).id;
  insideTeam.add(id);
  console.log(`folder "${n}" created for ${who}`);
  return json({ id, created: true });
}

async function routeFile(req: Request) {
  const who = await editorEmail(req);
  const { name, parentId } = await req.json();
  const n = cleanName(name);
  const admin = await adminToken();
  await assertInsideTeam(parentId, admin);
  const c = await gfetch(`${DRIVE}/files?fields=id&supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: n, parents: [parentId] }),
  });
  if (!c.ok) await driveError(c, `Creating "${n}"`);
  const id = (await c.json()).id;
  console.log(`file "${n}" created for ${who}`);
  return json({ id });
}

function storageOf(b: { storageQuota?: { limit?: string; usage?: string } }) {
  const quota = b.storageQuota || {};
  const limit = Number(quota.limit || 0), used = Number(quota.usage || 0);
  return limit ? { usedGB: +(used / 1e9).toFixed(2), limitGB: +(limit / 1e9).toFixed(2), freeGB: +((limit - used) / 1e9).toFixed(2) } : null;
}

// Public: says only whether pushes can work. No account details or storage numbers.
async function routeHealth() {
  const admin = await adminToken();
  const r = await gfetch(`${DRIVE}/about?fields=user(emailAddress)`, { headers: { Authorization: `Bearer ${admin}` } });
  if (!r.ok) await driveError(r, 'Checking the admin Drive');
  const b = await r.json();
  if (String(b.user?.emailAddress || '').toLowerCase() !== ADMIN_EMAIL) {
    throw new ApiError('admin_reconnect_required', 'The connected account is not the WeviSync admin — the admin must reconnect.', 503);
  }
  return json({ ok: true });
}

async function routeAdminConnect(req: Request) {
  const { code, redirect_uri, code_verifier } = await req.json();
  if (!code || !redirect_uri) throw new ApiError('bad_request', 'code and redirect_uri are required.');
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/callback$/.test(String(redirect_uri))) {
    throw new ApiError('bad_request', 'Unexpected redirect_uri.');
  }
  const params: Record<string, string> = {
    code, redirect_uri, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'authorization_code',
  };
  if (code_verifier) params.code_verifier = code_verifier;
  const t = await gfetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params),
  });
  const tok = await t.json().catch(() => ({}));
  if (!t.ok) throw new ApiError('bad_request', `Google sign-in failed: ${tok?.error_description || tok?.error || t.status}`);
  if (!tok.refresh_token) throw new ApiError('bad_request', 'Google did not return a long-lived token — run the connect script again.');
  const ab = await gfetch(`${DRIVE}/about?fields=user(emailAddress),storageQuota`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
  const aboutBody = await ab.json().catch(() => ({}));
  const email = String(aboutBody?.user?.emailAddress || '');
  if (email.toLowerCase() !== ADMIN_EMAIL) {
    throw new ApiError('not_allowed', 'Only the WeviSync admin account can be connected here.', 403);
  }
  const { error } = await db.from('wevisync_admin').upsert({ id: 1, email, refresh_token: tok.refresh_token, updated_at: new Date().toISOString() });
  if (error) throw new ApiError('server_error', 'Could not save the admin connection.', 500);
  adminCache = { token: tok.access_token, exp: Date.now() + (tok.expires_in || 3600) * 1000 };
  return json({ ok: true, email, storage: storageOf(aboutBody) });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const path = new URL(req.url).pathname.replace(/^.*\/wevisync-drive/, '') || '/';
  try {
    if (path === '/health' && req.method === 'GET') return await routeHealth();
    if (req.method !== 'POST') throw new ApiError('not_found', 'Not found.', 404);
    if (path === '/folder') return await routeFolder(req);
    if (path === '/file') return await routeFile(req);
    if (path === '/admin/connect') return await routeAdminConnect(req);
    throw new ApiError('not_found', 'Not found.', 404);
  } catch (e) {
    if (e instanceof ApiError) return json({ error: { code: e.code, message: e.message } }, e.status);
    console.error('unexpected', e);
    return json({ error: { code: 'server_error', message: 'Unexpected server error.' } }, 500);
  }
});
