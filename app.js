const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const db = require('./db');
const T = require('./tasks');
const notes = require('./notes-service');
const { createBackup, extractDatabase } = require('./backup');
const { HttpError, UNITS, RECUR } = require('./fields');

const app = express();
const sessionLifetime = 7 * 24 * 60 * 60;
const sessionCookie = 'todolist_session';
const googleDriveScope = 'https://www.googleapis.com/auth/drive.appdata';

// Keep local development convenient without exposing these values to the browser.
// Existing process variables always win over values in .env.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}
const sessionSecret = process.env.AUTH_SECRET
  ? Buffer.from(process.env.AUTH_SECRET)
  : crypto.randomBytes(32);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

const safeNext = (value) => (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')
  ? value
  : '/');
const signSession = (username) => {
  const payload = Buffer.from(JSON.stringify({
    username,
    expires: Math.floor(Date.now() / 1000) + sessionLifetime,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
};
const readSession = (req) => {
  const value = (req.get('cookie') || '').split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${sessionCookie}=`))
    ?.slice(sessionCookie.length + 1);
  if (!value) return null;

  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof session.username === 'string' && Number.isInteger(session.expires)
      && session.expires > Math.floor(Date.now() / 1000)
      ? session.username
      : null;
  } catch {
    return null;
  }
};
const setSessionCookie = (res, token) => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.set('Set-Cookie', `${sessionCookie}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetime}${secure}`);
};

const googleConfig = () => ({
  clientId: process.env.GOOGLE_CLIENT_ID || process.env.OAUTH_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET || process.env.OAUTH_CLIENT_SECRET,
});
const driveRedirectUri = (req) => process.env.GOOGLE_REDIRECT_URI || `${req.protocol}://${req.get('host')}/backup/google-drive/callback`;
const encodeState = (value) => {
  const payload = Buffer.from(JSON.stringify({ ...value, exp: Math.floor(Date.now() / 1000) + 10 * 60 })).toString('base64url');
  return `${payload}.${crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url')}`;
};
const decodeState = (value) => {
  try {
    const [payload, signature] = value.split('.');
    const expected = crypto.createHmac('sha256', sessionSecret).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (!payload || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return state.exp > Math.floor(Date.now() / 1000) ? state : null;
  } catch { return null; }
};
const tokenKey = () => crypto.createHash('sha256').update(sessionSecret).digest();
const encryptToken = (value) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
};
const decryptToken = (value) => {
  const data = Buffer.from(value, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
};
const requireGoogleConfig = () => {
  const config = googleConfig();
  if (!config.clientId || !config.clientSecret || !process.env.AUTH_SECRET) {
    throw new HttpError(503, 'Google Drive backup is not configured (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and stable AUTH_SECRET are required)');
  }
  return config;
};
const exchangeGoogleToken = async (params) => {
  const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  if (!response.ok) throw new HttpError(502, `Google authorization failed: ${await response.text()}`);
  return response.json();
};
const getDriveAccessToken = async (username) => {
  const stored = db.prepare('SELECT refresh_token FROM google_drive_tokens WHERE username = ?').get(username);
  if (!stored) throw new HttpError(400, 'Connect Google Drive before backing up');
  const config = requireGoogleConfig();
  const token = await exchangeGoogleToken({ client_id: config.clientId, client_secret: config.clientSecret, refresh_token: decryptToken(stored.refresh_token), grant_type: 'refresh_token' });
  return token.access_token;
};

const uploadToGoogleDrive = async (username, content, { filename, mimeType } = {}) => {
  const accessToken = await getDriveAccessToken(username);
  const targetName = filename || 'todolist-backup.zip';
  const targetMime = mimeType || 'application/zip';

  // 1. Search only this app's hidden Drive data.
  const escapedName = targetName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const searchParams = new URLSearchParams({
    q: `'appDataFolder' in parents and name = '${escapedName}' and trashed = false`,
    spaces: 'appDataFolder',
    fields: 'files(id,name)',
  });
  const searchUrl = `https://www.googleapis.com/drive/v3/files?${searchParams}`;

  const searchRes = await fetch(searchUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!searchRes.ok) {
    throw new HttpError(502, `Google Drive search failed: ${await searchRes.text()}`);
  }

  const { files = [] } = await searchRes.json();
  const existingFileId = files[0]?.id;

  // 2. Build multipart payload (omit `parents` when updating an existing file)
  const boundary = `todolist-${crypto.randomBytes(12).toString('hex')}`;
  const metadata = JSON.stringify(
    existingFileId
      ? { name: targetName, mimeType: targetMime }
      : { name: targetName, mimeType: targetMime, parents: ['appDataFolder'] }
  );

  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${targetMime}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--`),
  ]);

  // 3. PATCH existing fileId to add a new version, or POST if first upload
  const uploadParams = new URLSearchParams({
    uploadType: 'multipart',
    fields: 'id,name,modifiedTime',
  });
  const uploadUrl = existingFileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFileId)}?${uploadParams}`
    : `https://www.googleapis.com/upload/drive/v3/files?${uploadParams}`;

  const response = await fetch(uploadUrl, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!response.ok) {
    throw new HttpError(502, `Google Drive upload failed: ${await response.text()}`);
  }

  return response.json();
};

const findDriveBackup = async (accessToken) => {
  const params = new URLSearchParams({
    q: "'appDataFolder' in parents and name = 'todolist-backup.zip' and trashed = false",
    spaces: 'appDataFolder',
    fields: 'files(id,name)',
  });
  const response = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new HttpError(502, `Google Drive search failed: ${await response.text()}`);
  const { files = [] } = await response.json();
  return files[0] || null;
};

const listDriveBackupRevisions = async (accessToken, fileId) => {
  const fields = 'revisions(id,modifiedTime,size)';
  const response = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/revisions?fields=${fields}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!response.ok) throw new HttpError(502, `Google Drive version listing failed: ${await response.text()}`);
  const { revisions = [] } = await response.json();
  return revisions;
};

const restoreTaskDatabase = (databaseBytes) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'todolist-restore-'));
  const tempPath = path.join(tempDir, 'restore.db');
  let source;
  try {
    fs.writeFileSync(tempPath, databaseBytes);
    source = new Database(tempPath, { readonly: true, fileMustExist: true });
    if (source.pragma('integrity_check', { simple: true }) !== 'ok'
      || source.pragma('foreign_key_check').length) {
      throw new HttpError(422, 'The selected backup database failed integrity checks');
    }

    const snapshot = {};
    for (const table of ['lists', 'tasks']) {
      const sourceColumns = source.pragma(`table_info(${table})`).map((column) => column.name);
      const targetColumns = db.pragma(`table_info(${table})`);
      if (!sourceColumns.length) throw new HttpError(422, 'The selected backup is not a ToDoList database');
      const sourceSet = new Set(sourceColumns);
      const missingRequired = targetColumns.filter((column) =>
        column.notnull && column.dflt_value === null && !column.pk && !sourceSet.has(column.name));
      if (missingRequired.length) throw new HttpError(422, 'The selected backup is not compatible with this version');
      snapshot[table] = {
        columns: targetColumns.map((column) => column.name).filter((name) => sourceSet.has(name)),
        rows: source.prepare(`SELECT * FROM ${table}`).all(),
      };
    }
    if (!snapshot.lists.rows.length) throw new HttpError(422, 'The selected backup contains no task lists');

    const quote = (name) => `"${name.replace(/"/g, '""')}"`;
    const restore = db.transaction(() => {
      db.pragma('defer_foreign_keys = ON');
      db.exec('DELETE FROM tasks; DELETE FROM lists;');
      for (const table of ['lists', 'tasks']) {
        const { columns, rows } = snapshot[table];
        const insert = db.prepare(
          `INSERT INTO ${table} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        );
        for (const row of rows) insert.run(columns.map((column) => row[column]));
      }
    });
    restore();
    return { lists: snapshot.lists.rows.length, tasks: snapshot.tasks.rows.length };
  } finally {
    source?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};


app.uploadBackupToGoogleDrive = async (req, backupPath) => {
  const username = readSession(req);
  if (!username || !db.prepare('SELECT 1 FROM auth_users WHERE username = ?').get(username)) {
    throw new HttpError(401, 'Authentication required');
  }
  return uploadToGoogleDrive(username, await fs.promises.readFile(backupPath), {
    filename: path.basename(backupPath),
    mimeType: 'application/x-sqlite3',
  });
};

app.get('/login', (req, res) => {
  res.render('login', { next: safeNext(req.query.next), error: '' });
});
app.post('/login', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
  const username = typeof req.body.username === 'string' ? req.body.username : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = db.prepare('SELECT password_hash FROM auth_users WHERE username = ?').get(username);
  if (!user || !await bcrypt.compare(password, user.password_hash)) {
    return res.status(401).render('login', {
      next: safeNext(req.body.next),
      error: 'Incorrect username or password.',
    });
  }
  setSessionCookie(res, signSession(username));
  res.redirect(303, safeNext(req.body.next));
});

app.use((req, res, next) => {
  if (req.path === '/style.css') return next();
  const username = readSession(req);
  if (username && db.prepare('SELECT 1 FROM auth_users WHERE username = ?').get(username)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Authentication required' });
  res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.post('/logout', (req, res) => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.set('Set-Cookie', `${sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
  res.redirect(303, '/login');
});

const idParam = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'Not found');
  return n;
};
const str = (v) => (typeof v === 'string' ? v : '');

/* ---------- pages ---------- */
app.get('/', (req, res) => {
  const first = db.prepare('SELECT id FROM lists ORDER BY id LIMIT 1').get() || T.createList('My Tasks');
  res.redirect(`/lists/${first.id}`);
});

app.get('/lists/:id', (req, res) => {
  const list = T.getList(idParam(req.params.id));
  const filters = {};
  for (const k of ['show', 'q', 'status', 'category', 'alloc', 'tag', 'sort', 'dir']) filters[k] = str(req.query[k]);
  const view = T.buildTree(list.id, filters);

  const data = Object.fromEntries(view.flat.map((n) => {
    const { children, ...rest } = n;
    return [n.id, rest];
  }));

  res.render('index', {
    list, lists: db.prepare('SELECT id, name FROM lists ORDER BY id').all(),
    ...view, f: filters, today: T.today(), UNITS, RECUR,
    json: JSON.stringify(data).replace(/</g, '\\u003c'),
  });
});

app.get('/lists/:id/export.json', (req, res) => {
  const out = T.exportList(idParam(req.params.id));
  res.attachment(`${out.list.name.replace(/[^\w.-]+/g, '_') || 'tasklist'}.json`).json(out);
});

app.get('/download/backup.zip', async (req, res) => {
  const archive = await createBackup(db);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  res.type('application/zip');
  res.attachment(`todolist-backup-${stamp}.zip`);
  res.send(archive);
});

app.get('/api/backup/versions', async (req, res, next) => {
  try {
    const accessToken = await getDriveAccessToken(readSession(req));
    const file = await findDriveBackup(accessToken);
    if (!file) return res.json({ versions: [] });
    const revisions = await listDriveBackupRevisions(accessToken, file.id);
    revisions.sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime));
    res.json({ versions: revisions });
  } catch (e) { next(e); }
});

app.post('/api/backup/restore', async (req, res, next) => {
  try {
    const revisionId = str(req.body?.revisionId);
    if (!revisionId || revisionId.length > 200) throw new HttpError(400, 'A backup version is required');

    const accessToken = await getDriveAccessToken(readSession(req));
    const file = await findDriveBackup(accessToken);
    if (!file) throw new HttpError(404, 'No Google Drive backup was found');
    const revisions = await listDriveBackupRevisions(accessToken, file.id);
    if (!revisions.some((revision) => revision.id === revisionId)) {
      throw new HttpError(404, 'The selected backup version was not found');
    }

    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}/revisions/${encodeURIComponent(revisionId)}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!response.ok) throw new HttpError(502, `Google Drive restore download failed: ${await response.text()}`);

    let databaseBytes;
    try { databaseBytes = extractDatabase(Buffer.from(await response.arrayBuffer())); } catch {
      throw new HttpError(422, 'The selected Google Drive version is not a valid ToDoList backup');
    }
    res.json({ ok: true, restored: restoreTaskDatabase(databaseBytes) });
  } catch (e) { next(e); }
});

app.get('/backup/google-drive', (req, res, next) => {
  try {
    const config = requireGoogleConfig();
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = encodeState({ username: readSession(req), verifier });
    const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: driveRedirectUri(req), response_type: 'code', scope: googleDriveScope, access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${query}`);
  } catch (e) { next(e); }
});

app.get('/backup/google-drive/callback', async (req, res, next) => {
  try {
    const state = decodeState(str(req.query.state));
    if (!state || state.username !== readSession(req)) throw new HttpError(400, 'Invalid or expired Google authorization state');
    if (req.query.error) throw new HttpError(400, `Google authorization cancelled: ${req.query.error}`);
    const config = requireGoogleConfig();
    const token = await exchangeGoogleToken({ client_id: config.clientId, client_secret: config.clientSecret, code: str(req.query.code), code_verifier: state.verifier, grant_type: 'authorization_code', redirect_uri: driveRedirectUri(req) });
    if (!token.refresh_token) throw new HttpError(502, 'Google did not return a refresh token; try connecting again');
    db.prepare(`INSERT INTO google_drive_tokens (username, refresh_token, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(username) DO UPDATE SET refresh_token = excluded.refresh_token, updated_at = datetime('now')`).run(state.username, encryptToken(token.refresh_token));
    const file = await uploadToGoogleDrive(state.username, await createBackup(db));
    const fileName = JSON.stringify(file.name || 'backup').replace(/</g, '\\u003c');
    res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Backup complete</title><script>window.opener?.postMessage({type:'todolist-google-drive-backup',ok:true,file:${fileName}}, window.location.origin); window.close();</script><p>Backup complete. This window can be closed.</p>`);
  } catch (e) { next(e); }
});

/* ---------- JSON API ---------- */
app.post('/api/lists', (req, res) => res.status(201).json(T.createList(req.body.name)));
app.patch('/api/lists/:id', (req, res) => res.json(T.renameList(idParam(req.params.id), req.body.name)));
app.delete('/api/lists/:id', (req, res) => { T.deleteList(idParam(req.params.id)); res.json({ ok: true }); });
app.get('/api/notifications', (req, res) => res.json(T.notificationAgenda()));
app.post('/api/notifications/email', async (req, res, next) => {
  try {
    const { MAILGUN_API_KEY, FROM, TO } = process.env;
    if (!MAILGUN_API_KEY || !FROM || !TO) throw new HttpError(503, 'Email is not configured (MAILGUN_API_KEY, FROM, and TO are required)');
    const { agenda, date } = T.notificationAgenda();
    const labels = { overdue: 'Overdue', today: 'Due today', tomorrow: 'Due tomorrow', next7: 'Due in the next 7 days', upcoming: 'Coming up next' };
    const lines = [`Task agenda for ${date}`, ''];
    for (const [key, label] of Object.entries(labels)) {
      lines.push(`${label}:`);
      if (!agenda[key].length) lines.push('  None');
      else agenda[key].forEach((t) => lines.push(`  - ${t.title} [${t.list_name}] (${t.agenda_date})`));
      lines.push('');
    }

    const auth = Buffer.from(`api:${MAILGUN_API_KEY}`).toString('base64');
    const body = new URLSearchParams({
      from: FROM,
      to: TO,
      subject: `Task agenda for ${date}`,
      text: lines.join('\n'),
    });
    const mail = await fetch('https://api.mailgun.net/v3/sandbox5db0b42938cb4d2c837a43fe8dcd57ab.mailgun.org/messages', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    if (!mail.ok) throw new HttpError(502, `Email provider error: ${await mail.text()}`);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.post('/api/tasks', (req, res) => {
  const b = req.body;
  res.status(201).json(T.createTask({
    listId: idParam(b.list_id),
    parentId: b.parent_id ? idParam(b.parent_id) : null,
    afterId: b.after_id ? idParam(b.after_id) : null,
    title: b.title,
  }));
});
app.patch('/api/tasks/:id', (req, res) => res.json(T.updateTask(idParam(req.params.id), req.body || {})));
app.delete('/api/tasks/:id', (req, res) => { T.deleteTask(idParam(req.params.id)); res.json({ ok: true }); });
app.post('/api/tasks/:id/move', (req, res) => {
  T.moveTask(idParam(req.params.id), str(req.body.action));
  res.json({ ok: true });
});
app.get('/api/tasks/:id/notes', async (req, res) => {
  const task = T.getTask(idParam(req.params.id));
  if (!task.notes_id) {
    await notes.checkHealth();
    return res.json({ note: null });
  }
  res.json({ note: notes.validateNote(await notes.getNote(task.notes_id)) });
});
app.put('/api/tasks/:id/notes', async (req, res) => {
  const taskId = idParam(req.params.id);
  const task = T.getTask(taskId);
  if (task.locked) throw new HttpError(423, 'Task is locked');
  const { title, body } = req.body || {};
  if (typeof title !== 'string' || !title.trim() || typeof body !== 'string') {
    throw new HttpError(400, 'A non-empty title and a body string are required');
  }

  let note;
  if (task.notes_id) {
    const existing = notes.validateNote(await notes.getNote(task.notes_id));
    note = notes.validateNote(await notes.updateNote(task.notes_id, {
      title,
      body,
      tags: existing.tags.map((tag) => tag.name),
      notebook_id: existing.notebook_id ?? null,
    }));
  } else {
    note = notes.validateNote(await notes.createNote({
      title,
      body,
      tags: [],
      notebook_id: null,
    }));
    T.setTaskNotesId(taskId, note.id);
  }
  res.json({ note });
});

/* ---------- errors ---------- */
app.use((req, res, next) => {
  // server.js registers this endpoint after the app's built-in routes.
  if (req.method === 'POST' && req.path === '/api/backup') return next();
  res.status(404).type('text').send('Not found');
});
app.use((err, req, res, _next) => {
  const status = err.status || (err.code && String(err.code).startsWith('SQLITE_') ? 400 : 500);
  if (status === 500) console.error(err);
  const message = status === 500 ? 'Internal error' : err.message;
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
  res.status(status).type('text').send(message);
});

module.exports = app;
