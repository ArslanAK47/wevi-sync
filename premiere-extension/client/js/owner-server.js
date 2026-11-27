/* ============================================
   WEVISYNC OWNER SERVER (admin-owned uploads)
   --------------------------------------------
   Every file/folder an editor pushes is CREATED by the admin account through the
   wevisync-drive server, so it is owned by the admin and uses the admin's Drive
   storage. The panel then uploads the bytes itself, straight to Google, into that
   admin-owned file (the editor has writer access via the shared Projects folder).
   Pure helpers (decideFileAction, describeServerError) are Node-exportable for tests.
   ============================================ */
(function () {
    'use strict';

    var TIMEOUT_MS = 20000;
    var MAX_TRIES = 3;

    function lower(s) { return String(s || '').toLowerCase(); }

    function isAdminOwned(file, adminEmails) {
        if (!file || !file.owners || !file.owners.length) return false;
        var admins = (adminEmails || []).map(lower);
        for (var i = 0; i < file.owners.length; i++) {
            if (admins.indexOf(lower(file.owners[i].emailAddress)) !== -1) return true;
        }
        return false;
    }

    /**
     * What to do with one file on push.
     * @param {object|null} existing  Drive file found by name in the target folder ({id, owners, ownedByMe})
     * @param {{editorOwned?:boolean, adminEmails?:string[]}} opts
     * @returns {'create-admin'|'create-self'|'overwrite'|'replace-legacy'}
     *   create-admin   : new file, created by the admin through the server
     *   create-self    : new file created by the editor (only lock files)
     *   overwrite      : upload a new revision into the existing file (admin-owned, or another editor's)
     *   replace-legacy : the existing file is the editor's OWN old upload (uses their storage):
     *                    create an admin-owned copy, upload into it, then trash the old one
     */
    function decideFileAction(existing, opts) {
        opts = opts || {};
        if (!existing) return opts.editorOwned ? 'create-self' : 'create-admin';
        if (opts.editorOwned) return 'overwrite';
        if (isAdminOwned(existing, opts.adminEmails)) return 'overwrite';
        if (existing.ownedByMe === true) return 'replace-legacy';
        return 'overwrite';
    }

    function describeServerError(code, message) {
        switch (code) {
            case 'admin_not_connected': return 'The admin has not connected Google Drive to WeviSync yet — ask the admin to run the connect step.';
            case 'admin_reconnect_required': return 'Admin must reconnect Google Drive (the admin connection expired) — ask the admin.';
            case 'admin_storage_full': return 'The admin Google Drive is full — ask the admin to free up space or upgrade storage.';
            case 'not_allowed': return message || 'Your Google account has no write access to the team Projects folder.';
            case 'outside_team_folder': return 'That folder is not inside the team Projects folder (check Settings → team folder).';
            case 'unreachable': return 'WeviSync server unreachable — push not started. Check your internet and try again in a minute.';
            default: return message || 'WeviSync server error.';
        }
    }

    function serverUrl() {
        return (typeof GoogleDriveConfig !== 'undefined' && GoogleDriveConfig.serverUrl) || '';
    }

    function makeError(code, message, retriable) {
        var e = new Error(describeServerError(code, message));
        e.code = code; e.retriable = !!retriable; e.serverError = true;
        return e;
    }

    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    async function call(path, body, token) {
        var url = serverUrl();
        if (!url) throw makeError('unreachable', 'WeviSync server URL is not configured.');
        var lastErr = null;
        for (var attempt = 1; attempt <= MAX_TRIES; attempt++) {
            var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
            try {
                var init = { method: body ? 'POST' : 'GET', headers: {} };
                if (ctrl) init.signal = ctrl.signal;
                if (token) init.headers['x-google-token'] = token;
                if (body) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
                var res = await fetch(url + path, init);
                var data = null;
                try { data = await res.json(); } catch (e) { data = null; }
                if (res.ok) return data || {};
                var code = (data && data.error && data.error.code) || ('http_' + res.status);
                var msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
                var retriable = res.status === 429 || res.status === 502 || res.status === 504 || code === 'drive_error';
                lastErr = makeError(code, msg, retriable);
                if (!retriable) throw lastErr;
            } catch (e) {
                if (e && e.serverError && !e.retriable) throw e;
                lastErr = (e && e.serverError) ? e : makeError('unreachable', e && e.message, true);
            } finally {
                if (timer) clearTimeout(timer);
            }
            if (attempt < MAX_TRIES) await sleep(800 * attempt);
        }
        throw lastErr || makeError('unreachable');
    }

    var WeviServer = {
        decideFileAction: decideFileAction,
        isAdminOwned: isAdminOwned,
        describeServerError: describeServerError,

        /** @returns {Promise<{ok:boolean, code?:string, message?:string, storage?:object}>} never throws */
        health: async function () {
            try {
                var d = await call('/health', null, null);
                return { ok: !!d.ok, storage: d.storage || null };
            } catch (e) {
                return { ok: false, code: e.code || 'unreachable', message: e.message };
            }
        },
        /** Find-or-create an admin-owned folder. @returns {Promise<string>} folder id */
        createFolder: async function (name, parentId, token) {
            var d = await call('/folder', { name: name, parentId: parentId }, token);
            if (!d.id) throw makeError('server_error', 'Server did not return a folder id.');
            return d.id;
        },
        /** Create a new admin-owned (empty) file. @returns {Promise<string>} file id */
        createFile: async function (name, parentId, token) {
            var d = await call('/file', { name: name, parentId: parentId }, token);
            if (!d.id) throw makeError('server_error', 'Server did not return a file id.');
            return d.id;
        }
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = WeviServer;
    if (typeof window !== 'undefined') window.WeviServer = WeviServer;
    else if (typeof globalThis !== 'undefined') globalThis.WeviServer = WeviServer;
})();
