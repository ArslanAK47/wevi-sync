/* LIVE end-to-end test of admin-owned pushes (v1.10.0+), against real Google Drive and the
   real wevisync-drive server, using the panel's own code (owner-server, google-drive, upload-xhr).
   Run: node premiere-extension/test/e2e-live.js
   A browser opens: sign in with ANY Google account that has access to the team Projects folder
   (an editor account tests the real editor case). The token stays in memory and is never
   printed or saved. Everything is created inside a "_wevisync_e2e_<time>" folder under Projects. */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { exec } = require('child_process');

const jsDir = path.join(__dirname, '..', 'client', 'js');
const ORDER = ['config.js', 'google-config.js', 'drive-errors.js', 'owner-server.js', 'jsx-escape.js',
    'project-id.js', 'drive-paths.js', 'google-drive.js', 'upload-xhr.js'];

// ---------- XMLHttpRequest shim on top of fetch (the panel uploads with XHR) ----------
function XHRShim() {
    const listeners = {};
    const self = {
        status: 0, statusText: '', responseText: '', timeout: 0, _headers: {}, _resHeaders: null,
        upload: { addEventListener() {} },
        addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
        open(method, url) { self._method = method; self._url = url; },
        setRequestHeader(k, v) { self._headers[k] = v; },
        getResponseHeader(k) { return self._resHeaders ? self._resHeaders.get(k) : null; },
        abort() { self._ctrl && self._ctrl.abort(); },
        send(body) {
            self._ctrl = new AbortController();
            let timedOut = false;
            const t = self.timeout ? setTimeout(() => { timedOut = true; self._ctrl.abort(); }, self.timeout) : null;
            if (body instanceof ArrayBuffer) body = Buffer.from(body);
            fetch(self._url, { method: self._method, headers: self._headers, body, redirect: 'manual', signal: self._ctrl.signal })
                .then(async res => {
                    self.status = res.status; self.statusText = res.statusText; self._resHeaders = res.headers;
                    self.responseText = await res.text();
                    (listeners.load || []).forEach(f => f());
                })
                .catch(() => (listeners[timedOut ? 'timeout' : 'error'] || []).forEach(f => f()))
                .finally(() => t && clearTimeout(t));
        }
    };
    return self;
}

function loadPanel() {
    const store = {};
    const ctx = {
        console: { log() {}, warn() {}, error: console.error, info() {} }, require, process, Buffer, URL, URLSearchParams,
        TextEncoder, TextDecoder, AbortController, fetch, setTimeout, clearTimeout, setInterval, clearInterval,
        XMLHttpRequest: XHRShim,
        localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
        document: { getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {}, createElement() { return { style: {}, classList: { add() {}, remove() {} }, appendChild() {}, setAttribute() {} }; } },
        navigator: { userAgent: 'e2e', platform: 'Win32' },
        location: { pathname: '/', href: 'file:///' },
        btoa: s => Buffer.from(s, 'binary').toString('base64'), atob: s => Buffer.from(s, 'base64').toString('binary'),
        CSInterface: function () { return { getSystemPath() { return os.tmpdir(); }, evalScript(s, cb) { cb && cb('{}'); }, addEventListener() {} }; },
        addEventListener() {}, removeEventListener() {}
    };
    ctx.window = ctx; ctx.globalThis = ctx; ctx.self = ctx;
    vm.createContext(ctx);
    const code = ORDER.map(f => fs.readFileSync(path.join(jsDir, f), 'utf8')).join('\n;\n') +
        '\n;window.__api = { GoogleDrive, GoogleDriveConfig, WeviServer, uploadFileWithProgress };';
    vm.runInContext(code, ctx, { filename: 'panel-e2e.js' });
    return ctx.__api;
}

// ---------- sign in (loopback + PKCE), token kept in memory ----------
function signIn(cfg) {
    return new Promise((resolve, reject) => {
        const b64 = b => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const verifier = b64(crypto.randomBytes(48));
        const challenge = b64(crypto.createHash('sha256').update(verifier).digest());
        const state = b64(crypto.randomBytes(16));
        let redirectUri = '';
        const srv = http.createServer(async (req, res) => {
            const u = new URL(req.url, 'http://127.0.0.1');
            if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body style="font-family:sans-serif;padding:40px"><h2>Signed in. The WeviSync test is running; you can close this tab.</h2></body></html>');
            srv.close();
            if (u.searchParams.get('state') !== state || !u.searchParams.get('code')) return reject(new Error('sign-in cancelled or state mismatch'));
            const r = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ code: u.searchParams.get('code'), redirect_uri: redirectUri, client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'authorization_code', code_verifier: verifier })
            });
            const j = await r.json();
            if (!r.ok || !j.access_token) return reject(new Error('token exchange failed: ' + (j.error || r.status)));
            resolve(j.access_token);
        });
        srv.listen(0, '127.0.0.1', () => {
            redirectUri = `http://127.0.0.1:${srv.address().port}/callback`;
            const auth = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
                client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code', scope: cfg.scopes.join(' '),
                prompt: 'select_account', code_challenge: challenge, code_challenge_method: 'S256', state
            });
            console.log('Opening the browser: sign in with a Google account that can open the team Projects folder.');
            exec(`start "" "${auth}"`, { shell: 'cmd.exe' });
        });
        setTimeout(() => reject(new Error('sign-in timed out (5 min)')), 5 * 60 * 1000);
    });
}

// ---------- test helpers ----------
const results = [];
async function step(name, fn) {
    try { const note = await fn(); results.push({ name, ok: true, note }); console.log(`PASS  ${name}${note ? '  (' + note + ')' : ''}`); }
    catch (e) { results.push({ name, ok: false, note: e.message }); console.log(`FAIL  ${name}  -> ${e.message}`); }
}
function check(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
    const api = loadPanel();
    const { GoogleDrive, GoogleDriveConfig: cfg, WeviServer, uploadFileWithProgress } = api;
    const token = await signIn(cfg);
    GoogleDrive.getValidToken = async () => token;
    GoogleDrive.isAuthenticated = async () => true;
    const H = { Authorization: `Bearer ${token}` };
    const D = 'https://www.googleapis.com/drive/v3';
    const meta = async id => (await fetch(`${D}/files/${id}?fields=id,name,size,md5Checksum,trashed,ownedByMe,owners(emailAddress),parents&supportsAllDrives=true`, { headers: H })).json();
    const admins = cfg.adminEmails.map(s => s.toLowerCase());
    const isAdminOwned = m => (m.owners || []).some(o => admins.includes(String(o.emailAddress).toLowerCase()));

    const me = (await (await fetch(`${D}/about?fields=user(emailAddress)`, { headers: H })).json()).user.emailAddress;
    const meIsAdmin = admins.includes(me.toLowerCase());
    console.log(`Signed in as ${meIsAdmin ? 'the ADMIN account' : 'an EDITOR account (' + me + ')'}\n`);

    const team = cfg.teamProjectsFolderId;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wevisync-e2e-'));
    let projectId, subId, smallId, bigId;
    const smallText = 'WeviSync e2e small file ' + stamp + '\n'.repeat(3);
    const bigPath = path.join(tmp, 'big_clip.bin');
    fs.writeFileSync(bigPath, crypto.randomBytes(20 * 1024 * 1024)); // 20 MB -> resumable path
    const md5 = b => crypto.createHash('md5').update(b).digest('hex');

    await step('server health', async () => {
        const h = await WeviServer.health();
        check(h.ok, h.message || 'not ok');
        return h.storage ? `${h.storage.freeGB} GB free on admin Drive` : '';
    });
    await step('server refuses folders outside Projects', async () => {
        try { await WeviServer.createFolder('x', 'root', token); } catch (e) { check(e.code === 'outside_team_folder', 'wrong error ' + e.code); return 'outside_team_folder'; }
        throw new Error('server created a folder outside Projects');
    });
    await step('server refuses a bad sign-in', async () => {
        try { await WeviServer.createFile('x', team, 'invalid-token'); } catch (e) { check(e.code === 'not_allowed', 'wrong error ' + e.code); return 'not_allowed'; }
        throw new Error('server accepted an invalid token');
    });
    await step('new project folder is admin-owned (resolveProjectFolder)', async () => {
        const r = await GoogleDrive.resolveProjectFolder({ cleanName: '_wevisync_e2e_' + stamp, projectId: 'e2e' + crypto.randomBytes(4).toString('hex') }, team);
        projectId = r.folderId;
        const m = await meta(projectId);
        check(isAdminOwned(m), 'owner is ' + JSON.stringify(m.owners));
        return m.name;
    });
    await step('subfolder is admin-owned and find-or-create reuses it', async () => {
        subId = await GoogleDrive.createFolderAsAdmin('Footage', projectId);
        const again = await GoogleDrive.createFolderAsAdmin('Footage', projectId);
        check(subId === again, 'second call made a duplicate folder');
        check(isAdminOwned(await meta(subId)), 'subfolder not admin-owned');
    });
    await step('small file: admin-owned, right size and MD5', async () => {
        const r = await uploadFileWithProgress('notes.txt', smallText, 'text/plain', subId);
        smallId = r.id;
        const m = await meta(smallId);
        check(isAdminOwned(m), 'owner is ' + JSON.stringify(m.owners));
        check(Number(m.size) === Buffer.byteLength(smallText), `size ${m.size}`);
        check(m.md5Checksum === md5(Buffer.from(smallText)), 'md5 mismatch');
    });
    await step('20 MB file (resumable upload): admin-owned, right size and MD5', async () => {
        const r = await uploadFileWithProgress('big_clip.bin', { filePath: bigPath }, 'application/octet-stream', subId, null, fs.statSync(bigPath).size);
        bigId = r.id;
        const m = await meta(bigId);
        check(isAdminOwned(m), 'owner is ' + JSON.stringify(m.owners));
        check(Number(m.size) === fs.statSync(bigPath).size, `size ${m.size}`);
        check(m.md5Checksum === md5(fs.readFileSync(bigPath)), 'md5 mismatch');
    });
    await step('unchanged re-push is skipped (MD5 match)', async () => {
        const r = await uploadFileWithProgress('big_clip.bin', { filePath: bigPath }, 'application/octet-stream', subId, null, fs.statSync(bigPath).size);
        check(r.skipped === true, 'was re-uploaded');
    });
    await step('changed file overwrites the same admin-owned file (no duplicate)', async () => {
        const r = await uploadFileWithProgress('notes.txt', smallText + 'edit', 'text/plain', subId);
        check(r.id === smallId, 'a new file was created instead of a new revision');
        const m = await meta(smallId);
        check(isAdminOwned(m) && m.md5Checksum === md5(Buffer.from(smallText + 'edit')), 'content/owner wrong');
    });
    await step('pull downloads the exact bytes', async () => {
        const r = await fetch(`${D}/files/${bigId}?alt=media&supportsAllDrives=true`, { headers: H });
        check(r.ok, 'HTTP ' + r.status);
        check(md5(Buffer.from(await r.arrayBuffer())) === md5(fs.readFileSync(bigPath)), 'downloaded bytes differ');
    });
    await step('lock file stays with the signed-in user and can be deleted', async () => {
        await GoogleDrive.writeLock(projectId, { by: 'e2e', at: Date.now() });
        const f = await GoogleDrive.findLockFile(projectId);
        check(f, 'lock not found');
        check((await meta(f.id)).ownedByMe === true, 'lock not owned by the signed-in user');
        check(await GoogleDrive.deleteLock(projectId) === true, 'deleteLock returned false');
        check(!(await GoogleDrive.findLockFile(projectId)), 'lock still there');
    });
    if (meIsAdmin) {
        results.push({ name: 'legacy editor-owned file is replaced', ok: true, note: 'SKIPPED: needs an editor account (covered by unit tests)' });
        console.log('SKIP  legacy editor-owned file replacement (sign in with an editor account to test it)');
    } else {
        await step("editor's own old file is replaced by an admin-owned copy and trashed", async () => {
            const c = await fetch(`${D}/files?fields=id&supportsAllDrives=true`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'legacy.txt', parents: [subId] }) });
            const oldId = (await c.json()).id;
            check((await meta(oldId)).ownedByMe === true, 'setup failed');
            const r = await uploadFileWithProgress('legacy.txt', 'new content', 'text/plain', subId);
            check(r.id !== oldId, 'old file was reused');
            check(isAdminOwned(await meta(r.id)), 'replacement not admin-owned');
            check((await meta(oldId)).trashed === true, 'old copy not trashed');
        });
    }

    // cleanup: only the owner (admin) can trash admin-owned items in My Drive
    if (meIsAdmin && projectId) {
        const t = await fetch(`${D}/files/${projectId}?supportsAllDrives=true`, { method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
        console.log(t.ok ? '\nCleanup: test folder moved to the admin Trash.' : '\nCleanup failed: HTTP ' + t.status);
    } else if (projectId) {
        console.log('\nCleanup: the admin must delete the "_wevisync_e2e_' + stamp + '" folder in Projects (editors cannot delete admin-owned files).');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    const failed = results.filter(r => !r.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('E2E ERROR: ' + e.message); process.exit(1); });
