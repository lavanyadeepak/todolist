const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('./db');
const T = require('./tasks');
const { createBackup } = require('./backup');
const { HttpError, UNITS, RECUR } = require('./fields');

const app = express();
const sessionLifetime = 7 * 24 * 60 * 60;
const sessionCookie = 'todolist_session';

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

/* ---------- JSON API ---------- */
app.post('/api/lists', (req, res) => res.status(201).json(T.createList(req.body.name)));
app.patch('/api/lists/:id', (req, res) => res.json(T.renameList(idParam(req.params.id), req.body.name)));
app.delete('/api/lists/:id', (req, res) => { T.deleteList(idParam(req.params.id)); res.json({ ok: true }); });
app.get('/api/notifications', (req, res) => res.json(T.notificationAgenda()));
app.get('/api/notes', (req, res) => {
  res.json({ notes: T.getQuickNotes(idParam(req.query.list_id)) });
});
app.post('/api/notes', (req, res) => {
  const body = req.body || {};
  const listId = idParam(body.list_id);
  res.status(201).json(T.createQuickNote(listId, str(body.scope), body.content));
});
app.patch('/api/notes/:id', (req, res) => {
  const body = req.body || {};
  res.json(T.updateQuickNote(idParam(req.params.id), idParam(body.list_id), body));
});
app.delete('/api/notes/:id', (req, res) => {
  T.deleteQuickNote(idParam(req.params.id), idParam((req.body || {}).list_id));
  res.json({ ok: true });
});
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

/* ---------- errors ---------- */
app.use((req, res) => res.status(404).type('text').send('Not found'));
app.use((err, req, res, _next) => {
  const status = err.status || (err.code && String(err.code).startsWith('SQLITE_') ? 400 : 500);
  if (status === 500) console.error(err);
  const message = status === 500 ? 'Internal error' : err.message;
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: message });
  res.status(status).type('text').send(message);
});

module.exports = app;
