const app = require('./app');
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const SqliteBackupManager = require('./backupManager');

const port = Number(process.env.PORT) || 3000;
// Listen on localhost unless HOST is set explicitly; use HTTPS when exposing it.
const host = process.env.HOST || '127.0.0.1';

app.listen(port, host, () => console.log(`ToDoList Web running at http://${host}:${port}`));

const db = new Database(path.join(__dirname, 'data', 'todolist.db'));
db.pragma('journal_mode = WAL');

const backupManager = new SqliteBackupManager({
  db,
  backupDir: path.join(__dirname, 'backups'),
  appName: 'todolist',
  maxBackups: 20, // Keeps the 20 most recent snapshots
});

// 1. Run on startup (only creates a file if changed since last check)
backupManager.createBackup().catch(console.error);

// 2. Check every 30 minutes; skips silently if no writes occurred
setInterval(() => {
  backupManager.createBackup().catch(console.error);
}, 30 * 60 * 1000);

// 3. Manual trigger for your "Backup to Google Drive" toolbar button
app.post('/api/backup', async (req, res) => {
  try {
    const result = await backupManager.createBackup({ force: true });
    if (!result?.path) {
      return res.status(409).json({ success: false, error: 'A backup is already in progress' });
    }
    const driveFile = await app.uploadBackupToGoogleDrive(req, result.path);
    res.json({ success: true, backup: result, driveFile });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// List available versions (revisions) of todolist-backup.zip in appDataFolder
app.get('/api/backup/versions', async (req, res) => {
  const accessToken = await getDriveAccessToken(req.user.username);
  const query = encodeURIComponent("name = 'todolist-backup.zip' and trashed = false");

  const searchRes = await fetch(
    `https://googleapis.com{query}&fields=files(id)`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const { files = [] } = await searchRes.json();
  if (!files[0]) return res.json({ versions: [] });

  const revRes = await fetch(
    `https://googleapis.com{files[0].id}/revisions?fields=revisions(id,modifiedTime,size)`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  res.json(await revRes.json());
});

