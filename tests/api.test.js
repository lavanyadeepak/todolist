process.env.DB_PATH = ':memory:';
process.env.AUTH_SECRET = 'test-auth-secret-for-google-drive';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const http = require('node:http');
const app = require('../app');
const db = require('../db');
const { createBackup } = require('../backup');

let base, server, session;
test.before(async () => {
  db.prepare('INSERT INTO auth_users (username, password_hash) VALUES (?, ?)').run(
    'tester', bcrypt.hashSync('test-password', 4).replace('$2b$', '$2y$'),
  );
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'tester', password: 'test-password', next: '/' }),
    redirect: 'manual',
  });
  assert.equal(login.status, 303);
  session = login.headers.get('set-cookie').split(';')[0];
});
test.after(() => server.close());

const call = async (method, url, body) => {
  const res = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Cookie: session,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text };
};

test('uses an inline sign-in form and cookie auth without a browser challenge', async () => {
  const page = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.match(page.headers.get('location'), /^\/login\?next=/);
  assert.equal(page.headers.get('www-authenticate'), null);

  const loginPage = await fetch(base + page.headers.get('location'));
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /<main class="login-card">/);
  assert.equal((await fetch(base + '/style.css')).status, 200);

  const unauthorizedApi = await fetch(base + '/api/notifications');
  assert.equal(unauthorizedApi.status, 401);
  assert.deepEqual(await unauthorizedApi.json(), { error: 'Authentication required' });

  const wrongPassword = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'tester', password: 'wrong-password', next: '/' }),
  });
  assert.equal(wrongPassword.status, 401);
  assert.match(await wrongPassword.text(), /Incorrect username or password/);

  const authenticated = await fetch(base + '/api/notifications', {
    headers: { Cookie: session },
  });
  assert.equal(authenticated.status, 200);

  const logout = await fetch(base + '/logout', {
    method: 'POST',
    headers: { Cookie: session },
    redirect: 'manual',
  });
  assert.equal(logout.status, 303);
  const loggedOut = await fetch(base + '/api/notifications', { headers: { Cookie: logout.headers.get('set-cookie').split(';')[0] } });
  assert.equal(loggedOut.status, 401);
});

test('home redirects to a list and renders', async () => {
  const res = await fetch(base + '/', {
    redirect: 'manual',
    headers: { Cookie: session },
  });
  assert.equal(res.status, 302);
  const page = await call('GET', res.headers.get('location'));
  assert.equal(page.status, 200);
  assert.match(page.text, /ToDoList Web/);
  assert.match(page.text, /class="menu-bar"/);
  assert.match(page.text, /<summary>New<\/summary>/);
  assert.match(page.text, /data-act="new"/);
  assert.match(page.text, /data-act="sub"/);
  assert.match(page.text, /<summary>New<\/summary>\s*<div class="menu-items">\s*<button data-act="new"[^>]*>Task<\/button>\s*<button data-act="sub"[^>]*>Subtask<\/button>\s*<button data-act="delete"[^>]*>Delete<\/button>\s*<\/div>\s*<\/details>/);
  assert.match(page.text, /New List/);
  assert.match(page.text, /Rename List/);
  assert.match(page.text, /Delete List/);
  assert.match(page.text, /<summary>Arrange<\/summary>/);
  assert.match(page.text, /data-act="up"[^>]*>Move Up<\/button>/);
  assert.match(page.text, /data-act="down"[^>]*>Move Down<\/button>/);
  assert.match(page.text, /data-act="indent"[^>]*>Indent<\/button>/);
  assert.match(page.text, /data-act="outdent"[^>]*>Outdent<\/button>/);
  assert.match(page.text, /data-act="expand"[^>]*>Expand All<\/button>/);
  assert.match(page.text, /data-act="collapse"[^>]*>Collapse All<\/button>/);
  assert.match(page.text, /<summary>Arrange<\/summary>\s*<div class="menu-items">[\s\S]*?data-act="up"[^>]*>Move Up<\/button>[\s\S]*?data-act="down"[^>]*>Move Down<\/button>[\s\S]*?data-act="indent"[^>]*>Indent<\/button>[\s\S]*?data-act="outdent"[^>]*>Outdent<\/button>\s*<hr role="separator">[\s\S]*?data-act="expand"[^>]*>Expand All<\/button>[\s\S]*?data-act="collapse"[^>]*>Collapse All<\/button>\s*<\/div>\s*<\/details>/);
  assert.match(page.text, /<summary>Data<\/summary>/);
  assert.match(page.text, /export\.json/);
  assert.match(page.text, />Export JSON<\/a>/);
  assert.match(page.text, /Download Database/);
  assert.match(page.text, /Backup to Google Drive/);
  assert.match(page.text, /id="restore-drive-backup"/);
  assert.match(page.text, /<summary>Data<\/summary>\s*<div class="menu-items">\s*<a id="download-backup"[^>]*>Download Database<\/a>[\s\S]*?>Export JSON<\/a>\s*<hr role="separator">\s*<a id="drive-backup"[^>]*>Backup to Google Drive<\/a>[\s\S]*?<button id="restore-drive-backup"[^>]*>Restore from Google Drive<\/button>\s*<\/div>\s*<\/details>/);
  assert.match(page.text, /id="drive-restore-dialog"/);
  assert.match(page.text, /Sign out/);
  assert.match(page.text, /id="list-switch"/);
  assert.doesNotMatch(page.text, /id="list-name"|class="projectbar"/);
  assert.match(page.text, /id="notifications-button"/);
  assert.match(page.text, /name="show"/);
  assert.match(page.text, /name="q"/);
  assert.match(page.text, /name="status"/);
  assert.match(page.text, /name="category"/);
  assert.match(page.text, /name="tag"/);
  assert.match(page.text, /name="alloc"/);
  assert.match(page.text, /id="task-notes-open"/);
  assert.match(page.text, /id="task-notes-dialog"/);
  assert.doesNotMatch(page.text, /quick-notes|Quick Notes/);
  assert.equal((await call('GET', '/api/notes')).status, 404);
});

test('task notes create, update, preserve note metadata, and handle service outages', async () => {
  const storedNotes = new Map();
  let nextId = 1;
  let lastUpdatePayload;
  let notesApiAvailable = true;
  const notesServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const noteId = req.url.match(/^\/api\/notes\/([^/]+)$/)?.[1];
    let note;
    if (req.method === 'GET' && req.url === '/api/health') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ status: 'ok' }));
    } else if (req.method === 'POST' && req.url === '/api/notes' && !notesApiAvailable) {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: 'Not found' }));
    } else if (req.method === 'POST' && req.url === '/api/notes') {
      note = { ...body, id: `note-${nextId++}`, tags: [], notebook_id: null };
      storedNotes.set(note.id, note);
      res.statusCode = 201;
    } else if (noteId && req.method === 'GET' && storedNotes.has(noteId)) {
      note = storedNotes.get(noteId);
    } else if (noteId && req.method === 'PUT' && storedNotes.has(noteId)) {
      lastUpdatePayload = body;
      note = {
        ...storedNotes.get(noteId),
        ...body,
        tags: body.tags.map((name, index) => ({ id: index + 1, name })),
      };
      storedNotes.set(noteId, note);
    } else {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: 'Not found' }));
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(note));
  });
  await new Promise((resolve) => notesServer.listen(0, '127.0.0.1', resolve));
  const previousBaseUrl = process.env.NOTES_BASE_URL;
  process.env.NOTES_BASE_URL = `http://127.0.0.1:${notesServer.address().port}`;
  const notesList = (await call('POST', '/api/lists', { name: 'Notes integration tests' })).json;
  try {
    const task = (await call('POST', '/api/tasks', { list_id: notesList.id, title: 'Notes task' })).json;
    assert.deepEqual((await call('GET', `/api/tasks/${task.id}/notes`)).json, { note: null });

    const created = await call('PUT', `/api/tasks/${task.id}/notes`, { title: 'Task notes', body: 'First draft' });
    assert.equal(created.status, 200);
    assert.equal(created.json.note.title, 'Task notes');
    assert.equal((await call('GET', `/api/tasks/${task.id}/notes`)).json.note.body, 'First draft');

    const saved = storedNotes.get(created.json.note.id);
    saved.tags = [{ id: 1, name: 'planning' }];
    saved.notebook_id = 9;
    const updated = await call('PUT', `/api/tasks/${task.id}/notes`, { title: 'Task notes', body: 'Updated' });
    assert.equal(updated.json.note.body, 'Updated');
    assert.deepEqual(lastUpdatePayload.tags, ['planning']);
    assert.deepEqual(storedNotes.get(saved.id).tags, [{ id: 1, name: 'planning' }]);
    assert.equal(storedNotes.get(saved.id).notebook_id, 9);

    const unlinked = (await call('POST', '/api/tasks', { list_id: notesList.id, title: 'Unavailable API task' })).json;
    notesApiAvailable = false;
    const missingApi = await call('PUT', `/api/tasks/${unlinked.id}/notes`, { title: 'Unavailable', body: '' });
    assert.equal(missingApi.status, 503);
    assert.match(missingApi.json.error, /Notes API endpoint \/api\/notes was not found/);

    process.env.NOTES_BASE_URL = 'http://127.0.0.1:1';
    assert.equal((await call('GET', `/api/tasks/${task.id}/notes`)).status, 503);
    const offlineTask = (await call('POST', '/api/tasks', { list_id: notesList.id, title: 'Offline notes task' })).json;
    assert.equal((await call('GET', `/api/tasks/${offlineTask.id}/notes`)).status, 503);
    assert.equal((await call('GET', '/lists/1')).status, 200);
  } finally {
    if (previousBaseUrl === undefined) delete process.env.NOTES_BASE_URL;
    else process.env.NOTES_BASE_URL = previousBaseUrl;
    await call('DELETE', `/api/lists/${notesList.id}`);
    await new Promise((resolve, reject) => notesServer.close((error) => error ? reject(error) : resolve()));
  }
});

test('create, nest, reorder, update, done, delete', async () => {
  const listId = 1;
  const a = (await call('POST', '/api/tasks', { list_id: listId, title: 'A' })).json;
  const b = (await call('POST', '/api/tasks', { list_id: listId, title: 'B' })).json;
  const c = (await call('POST', '/api/tasks', { list_id: listId, parent_id: a.id, title: 'A.1' })).json;
  assert.deepEqual([a.uid, b.uid, c.uid], [1, 2, 3]);

  // insert after A -> between A and B
  const mid = (await call('POST', '/api/tasks', { list_id: listId, after_id: a.id, title: 'Mid' })).json;
  let page = (await call('GET', `/lists/${listId}`)).text;
  const order = [...page.matchAll(/class="title">([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual(order, ['A', 'A.1', 'Mid', 'B']);

  // move B up, indent, outdent
  await call('POST', `/api/tasks/${b.id}/move`, { action: 'up' });
  await call('POST', `/api/tasks/${b.id}/move`, { action: 'indent' }); // under A (its previous sibling)
  page = (await call('GET', `/lists/${listId}`)).text;
  assert.match(page, new RegExp(`data-id="${b.id}" data-depth="1" data-parent="${a.id}"`));
  await call('POST', `/api/tasks/${b.id}/move`, { action: 'outdent' });
  page = (await call('GET', `/lists/${listId}`)).text;
  assert.match(page, new RegExp(`data-id="${b.id}" data-depth="0"`));

  // field validation
  assert.equal((await call('PATCH', `/api/tasks/${a.id}`, { priority: 11 })).status, 400);
  assert.equal((await call('PATCH', `/api/tasks/${a.id}`, { due_date: '2026-02-31' })).status, 400);
  assert.equal((await call('PATCH', `/api/tasks/${a.id}`, { color: 'red' })).status, 400);
  assert.equal((await call('PATCH', `/api/tasks/${a.id}`, { nope: 1 })).status, 400);
  assert.equal((await call('PATCH', `/api/tasks/${a.id}`, { title: '  ' })).status, 400);
  const ok = await call('PATCH', `/api/tasks/${a.id}`, { priority: 8, due_date: '2026-12-01', tags: 'x, y', color: '#FF0000' });
  assert.equal(ok.json.priority, 8);
  assert.equal(ok.json.color, '#ff0000');

  // marking a parent done completes subtasks
  const done = await call('PATCH', `/api/tasks/${a.id}`, { done: true });
  assert.ok(done.json.done_date);
  page = (await call('GET', `/lists/${listId}?show=incomplete`)).text;
  assert.doesNotMatch(page, /class="title">A\.1</);

  // lock blocks edits and deletes
  await call('PATCH', `/api/tasks/${mid.id}`, { locked: true });
  assert.equal((await call('PATCH', `/api/tasks/${mid.id}`, { title: 'x' })).status, 423);
  assert.equal((await call('DELETE', `/api/tasks/${mid.id}`)).status, 423);
  await call('PATCH', `/api/tasks/${mid.id}`, { locked: false });

  // delete cascades
  await call('DELETE', `/api/tasks/${a.id}`);
  const gone = await call('PATCH', `/api/tasks/${c.id}`, { title: 'x' });
  assert.equal(gone.status, 404);
});

test('recurring task resets with advanced dates; spawn-copy mode keeps the old one', async () => {
  const t = (await call('POST', '/api/tasks', { list_id: 1, title: 'Weekly review' })).json;
  await call('PATCH', `/api/tasks/${t.id}`, { start_date: '2026-11-22', due_date: '2026-11-29', recur_freq: 'weekly', recur_interval: 1 });
  const r = await call('PATCH', `/api/tasks/${t.id}`, { done: true });
  assert.equal(r.json.done_date, null);
  assert.equal(r.json.due_date, '2026-12-06');
  assert.equal(r.json.percent_done, 0);

  const yearly = (await call('POST', '/api/tasks', { list_id: 1, title: 'Yearly review' })).json;
  await call('PATCH', `/api/tasks/${yearly.id}`, {
    start_date: '2026-11-22', due_date: '2026-11-29', recur_freq: 'yearly', recur_interval: 1,
  });
  const yearlyDone = await call('PATCH', `/api/tasks/${yearly.id}`, { percent_done: 100 });
  assert.equal(yearlyDone.json.done_date, null);
  assert.equal(yearlyDone.json.start_date, '2027-11-22');
  assert.equal(yearlyDone.json.due_date, '2027-11-29');
  assert.equal(yearlyDone.json.percent_done, 0);

  const m = (await call('POST', '/api/tasks', { list_id: 1, title: 'Rent' })).json;
  await call('PATCH', `/api/tasks/${m.id}`, { due_date: '2026-01-31', recur_freq: 'monthly', recur_reuse: false });
  const done = await call('PATCH', `/api/tasks/${m.id}`, { done: true });
  assert.ok(done.json.done_date);
  const page = (await call('GET', '/lists/1?q=Rent')).text;
  assert.equal([...page.matchAll(/class="title">Rent</g)].length, 2);
  assert.match(page, /28-02-2026/); // Jan 31 + 1 month clamps to Feb 28
});

test('notifications summarize incomplete dated tasks across lists', async () => {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const dated = (await call('POST', '/api/tasks', { list_id: 1, title: 'Notification task' })).json;
  await call('PATCH', `/api/tasks/${dated.id}`, { start_date: today, due_date: today });
  const result = await call('GET', '/api/notifications');
  assert.equal(result.status, 200);
  assert.ok(result.json.counts.today >= 1);
  assert.ok(result.json.agenda.today.some((task) => task.title === 'Notification task'));

  const undated = (await call('POST', '/api/tasks', { list_id: 1, title: 'No due date' })).json;
  await call('PATCH', `/api/tasks/${undated.id}`, { start_date: today });
  const withoutDueDate = await call('GET', '/api/notifications');
  assert.ok(!Object.values(withoutDueDate.json.agenda).flat().some((task) => task.title === 'No due date'));
});

test('filters, sort, XSS escaping, lists, export', async () => {
  const x = (await call('POST', '/api/tasks', { list_id: 1, title: '<script>alert(1)</script>' })).json;
  await call('PATCH', `/api/tasks/${x.id}`, { comments: '</script><b>boom</b>', status: 'Blocked' });
  const page = (await call('GET', '/lists/1?status=Blocked')).text;
  assert.doesNotMatch(page, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(page, /<\/script><b>boom/);
  assert.match(page, /&lt;script&gt;alert\(1\)/);

  assert.equal((await call('GET', '/lists/1?sort=bogus&dir=sideways')).status, 200);
  assert.equal((await call('GET', '/lists/999')).status, 404);

  const l2 = (await call('POST', '/api/lists', { name: 'Second' })).json;
  assert.equal((await call('POST', '/api/tasks', { list_id: l2.id, title: 'Other' })).json.uid, 1);
  assert.equal((await call('DELETE', `/api/lists/${l2.id}`)).status, 200);
  assert.equal((await call('DELETE', '/api/lists/1')).status, 400); // last list

  const exp = await call('GET', '/lists/1/export.json');
  assert.equal(exp.json.app, 'todolist-web');
  assert.ok(exp.json.tasks.length > 0);
});

test('downloads a flushed SQLite backup as a ZIP', async () => {
  const backup = await call('GET', '/download/backup.zip');
  assert.equal(backup.status, 200);
  assert.match(backup.text, /^PK/);
  assert.equal(backup.text.charCodeAt(0), 0x50);
  assert.equal(backup.text.charCodeAt(1), 0x4b);
});

test('uploads Drive backups to appDataFolder and updates matching backups', async () => {
  const authorization = await fetch(`${base}/backup/google-drive`, {
    headers: { Cookie: session },
    redirect: 'manual',
  });
  const authorizationUrl = new URL(authorization.headers.get('location'));
  assert.equal(authorizationUrl.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.appdata');

  const key = crypto.createHash('sha256').update(process.env.AUTH_SECRET).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update('test-refresh-token', 'utf8'), cipher.final()]);
  const encryptedToken = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  db.prepare(`INSERT INTO google_drive_tokens (username, refresh_token, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(username) DO UPDATE SET refresh_token = excluded.refresh_token`).run('tester', encryptedToken);

  const backupPath = path.join(os.tmpdir(), `todolist-drive-${process.pid}.db`);
  const backupContents = Buffer.from('sqlite-backup');
  await fs.writeFile(backupPath, backupContents);
  const originalFetch = global.fetch;
  const uploads = [];
  let searches = 0;
  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === 'oauth2.googleapis.com') {
      return new Response(JSON.stringify({ access_token: 'test-access-token' }), { status: 200 });
    }
    if (url.pathname === '/drive/v3/files') {
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
      assert.match(url.searchParams.get('q'), /'appDataFolder' in parents/);
      searches += 1;
      const files = searches === 1 ? [] : [{ id: 'existing-drive-file', name: path.basename(backupPath) }];
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      uploads.push({ url, options });
      return new Response(JSON.stringify({ id: 'existing-drive-file', name: path.basename(backupPath) }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const request = { get: () => session };
    await app.uploadBackupToGoogleDrive(request, backupPath);
    await app.uploadBackupToGoogleDrive(request, backupPath);

    assert.equal(uploads.length, 2);
    assert.equal(uploads[0].options.method, 'POST');
    assert.equal(uploads[0].url.searchParams.get('uploadType'), 'multipart');
    assert.match(uploads[0].options.body.toString(), /"parents":\["appDataFolder"\]/);
    assert.ok(uploads[0].options.body.includes(backupContents));
    assert.equal(uploads[1].options.method, 'PATCH');
    assert.equal(uploads[1].url.pathname, '/upload/drive/v3/files/existing-drive-file');
    assert.doesNotMatch(uploads[1].options.body.toString(), /"parents"/);
  } finally {
    global.fetch = originalFetch;
    await fs.rm(backupPath, { force: true });
  }
});

test('lists Drive backup versions and restores the selected version', async () => {
  const list = await call('POST', '/api/lists', { name: 'Restore test list' });
  const task = await call('POST', '/api/tasks', { list_id: list.json.id, title: 'Current title' });
  const snapshotPath = path.join(os.tmpdir(), `todolist-restore-${process.pid}.db`);
  await db.backup(snapshotPath);
  const snapshotDb = new Database(snapshotPath);
  snapshotDb.prepare('UPDATE tasks SET title = ? WHERE id = ?').run('Archived title', task.json.id);
  const archive = await createBackup(snapshotDb);
  snapshotDb.close();
  await fs.rm(snapshotPath, { force: true });

  await call('PATCH', `/api/tasks/${task.json.id}`, { title: 'Live title' });
  const key = crypto.createHash('sha256').update(process.env.AUTH_SECRET).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update('test-refresh-token', 'utf8'), cipher.final()]);
  const encryptedToken = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  db.prepare(`INSERT INTO google_drive_tokens (username, refresh_token, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(username) DO UPDATE SET refresh_token = excluded.refresh_token`).run('tester', encryptedToken);

  const originalFetch = global.fetch;
  const localOrigin = new URL(base).origin;
  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin === localOrigin) return originalFetch(input, options);
    if (url.hostname === 'oauth2.googleapis.com') {
      return new Response(JSON.stringify({ access_token: 'test-access-token' }), { status: 200 });
    }
    if (url.pathname === '/drive/v3/files') {
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
      return new Response(JSON.stringify({ files: [{ id: 'drive-backup-file' }] }), { status: 200 });
    }
    if (url.pathname.endsWith('/revisions')) {
      return new Response(JSON.stringify({
        revisions: [
          { id: 'older-version', modifiedTime: '2025-01-01T00:00:00Z', size: '100' },
          { id: 'selected-version', modifiedTime: '2025-02-01T00:00:00Z', size: '200' },
        ],
      }), { status: 200 });
    }
    if (url.pathname.endsWith('/revisions/selected-version')) return new Response(archive, { status: 200 });
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const versions = await call('GET', '/api/backup/versions');
    assert.equal(versions.status, 200);
    assert.deepEqual(versions.json.versions.map((version) => version.id), ['selected-version', 'older-version']);

    const restored = await call('POST', '/api/backup/restore', { revisionId: 'selected-version' });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.ok, true);
    assert.equal(db.prepare('SELECT title FROM tasks WHERE id = ?').get(task.json.id).title, 'Archived title');
    assert.equal(db.prepare('SELECT 1 FROM auth_users WHERE username = ?').get('tester') != null, true);
    assert.equal(db.prepare('SELECT 1 FROM google_drive_tokens WHERE username = ?').get('tester') != null, true);
  } finally {
    global.fetch = originalFetch;
  }
});
