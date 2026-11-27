#!/usr/bin/env node
/* One-time: connect the WeviSync ADMIN Google account to the wevisync-drive server.
   After this, every file an editor pushes is created by (owned by) the admin account,
   so it uses the admin's Drive storage instead of the editor's.

   Usage:  node scripts/connect-admin.js
   A browser opens: sign in with the admin account and allow access. The Google code
   is sent straight to the server, which keeps the long-lived token. Nothing secret is
   printed or saved on this PC. Run it again any time the panel says
   "Admin must reconnect Google Drive". */
'use strict';
const http = require('http');
const crypto = require('crypto');
const { exec } = require('child_process');

const CLIENT_ID = '491312886441-9o9r8t8e935covla98fnb3lu2ce0c2ec.apps.googleusercontent.com';
const ADMIN_EMAIL = 'legogames87@gmail.com';
const SERVER = 'https://bldlwwlqaacqskdfylru.supabase.co/functions/v1/wevisync-drive';

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const verifier = b64url(crypto.randomBytes(48));
const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
const state = b64url(crypto.randomBytes(16));

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
    const done = (ok, msg) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><body style="font-family:sans-serif;padding:40px"><h2>${ok ? '✅' : '❌'} ${msg}</h2><p>You can close this tab.</p></body></html>`);
        console.log((ok ? 'OK: ' : 'FAILED: ') + msg);
        server.close();
        setTimeout(() => process.exit(ok ? 0 : 1), 200);
    };
    if (url.searchParams.get('state') !== state) return done(false, 'State mismatch, run the script again.');
    const code = url.searchParams.get('code');
    if (!code) return done(false, 'Google did not return a code: ' + (url.searchParams.get('error') || 'unknown'));
    try {
        const r = await fetch(SERVER + '/admin/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, redirect_uri: redirectUri, code_verifier: verifier })
        });
        const body = await r.json().catch(() => ({}));
        if (r.ok && body.ok) {
            const h = await fetch(SERVER + '/health').then(x => x.json()).catch(() => ({}));
            const st = h.storage ? ` Drive: ${h.storage.usedGB} GB used of ${h.storage.limitGB} GB (${h.storage.freeGB} GB free).` : '';
            return done(true, `WeviSync admin connected as ${body.email}.${st}`);
        }
        return done(false, (body.error && body.error.message) || ('HTTP ' + r.status));
    } catch (e) {
        return done(false, 'Could not reach the WeviSync server: ' + e.message);
    }
});

let redirectUri = '';
server.listen(0, '127.0.0.1', () => {
    redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
    const auth = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'https://www.googleapis.com/auth/drive',
        access_type: 'offline',
        prompt: 'consent',
        login_hint: ADMIN_EMAIL,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state
    }).toString();
    console.log('Opening the browser for the admin Google sign-in...');
    console.log('If it does not open, paste this into your browser:\n' + auth + '\n');
    exec(`start "" "${auth}"`, { shell: 'cmd.exe' });
});
setTimeout(() => { console.log('Timed out after 5 minutes.'); process.exit(1); }, 5 * 60 * 1000);
