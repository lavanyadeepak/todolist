const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

class SqliteBackupManager {
  constructor({ db, backupDir, appName, maxBackups = 15 }) {
    this.db = db;
    this.backupDir = backupDir;
    this.appName = appName;
    this.maxBackups = maxBackups;
    this.lastDataVersion = null;
    this.isBackingUp = false;

    fs.mkdirSync(this.backupDir, { recursive: true });
  }

  getTimestamp() {
    // Produces YYYY-MM-DD_HH-mm-ss in local time
    const now = new Date();
    const offset = now.getTimezoneOffset() * 60000;
    return new Date(now - offset)
      .toISOString()
      .replace(/T/, '_')
      .replace(/:/g, '-')
      .slice(0, 19);
  }

  hasChangedSinceLastBackup() {
    const currentVersion = this.db.pragma('data_version', { simple: true });
    if (this.lastDataVersion === currentVersion) {
      return false;
    }
    this.lastDataVersion = currentVersion;
    return true;
  }

  async createBackup({ force = false } = {}) {
    if (this.isBackingUp) return null;
    if (!force && !this.hasChangedSinceLastBackup()) {
      return { skipped: true, reason: 'No database changes detected' };
    }

    this.isBackingUp = true;
    const filename = `${this.appName}_${this.getTimestamp()}.db`;
    const destPath = path.join(this.backupDir, filename);

    try {
      // 1. Non-blocking incremental backup (WAL-safe)
      await this.db.backup(destPath);

      // 2. Verify snapshot integrity before trusting it
      const verifyDb = new Database(destPath, { readonly: true });
      const check = verifyDb.pragma('integrity_check', { simple: true });
      verifyDb.close();

      if (check !== 'ok') {
        fs.unlinkSync(destPath);
        throw new Error(`Backup integrity check failed: ${check}`);
      }

      // 3. Prune old versions beyond maxBackups
      this.pruneOldBackups();

      return { skipped: false, path: destPath, filename };
    } finally {
      this.isBackingUp = false;
    }
  }

  pruneOldBackups() {
    const files = fs
      .readdirSync(this.backupDir)
      .filter((f) => f.startsWith(`${this.appName}_`) && f.endsWith('.db'))
      .sort(); // Lexicographical sort matches chronological order

    while (files.length > this.maxBackups) {
      const oldest = files.shift();
      fs.unlinkSync(path.join(this.backupDir, oldest));
    }
  }
}

module.exports = SqliteBackupManager;