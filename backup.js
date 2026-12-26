const fs = require('fs');
const os = require('os');
const path = require('path');

// ZIP entries use the "store" method. SQLite databases are already compressed
// poorly by generic deflate, and storing avoids extra CPU while keeping the
// backup format simple and dependency-free.
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function zip(entries) {
  const now = dosDateTime();
  const local = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0, 6); // flags
    header.writeUInt16LE(0, 8); // store
    header.writeUInt16LE(now.time, 10);
    header.writeUInt16LE(now.date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    local.push(header, name, data);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4); // made by
    directory.writeUInt16LE(20, 6); // version needed
    directory.writeUInt16LE(0, 8);
    directory.writeUInt16LE(0, 10);
    directory.writeUInt16LE(now.time, 12);
    directory.writeUInt16LE(now.date, 14);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt16LE(0, 30);
    directory.writeUInt16LE(0, 32);
    directory.writeUInt16LE(0, 34);
    directory.writeUInt16LE(0, 36);
    directory.writeUInt32LE(0, 38);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + data.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...local, ...central, end]);
}

function extractDatabase(archive) {
  if (!Buffer.isBuffer(archive) || archive.length < 22) throw new Error('Invalid backup archive');

  let endOffset = -1;
  const minOffset = Math.max(0, archive.length - 22 - 0xffff);
  for (let offset = archive.length - 22; offset >= minOffset; offset--) {
    if (archive.readUInt32LE(offset) === 0x06054b50
      && offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0 || archive.readUInt16LE(endOffset + 4) !== 0
    || archive.readUInt16LE(endOffset + 6) !== 0) {
    throw new Error('Invalid backup archive');
  }

  const entryCount = archive.readUInt16LE(endOffset + 10);
  const centralSize = archive.readUInt32LE(endOffset + 12);
  const centralOffset = archive.readUInt32LE(endOffset + 16);
  if (entryCount !== 1 || centralOffset + centralSize > endOffset) {
    throw new Error('Invalid backup archive');
  }

  const central = centralOffset;
  if (archive.readUInt32LE(central) !== 0x02014b50) throw new Error('Invalid backup archive');
  const flags = archive.readUInt16LE(central + 8);
  const method = archive.readUInt16LE(central + 10);
  const expectedCrc = archive.readUInt32LE(central + 16);
  const compressedSize = archive.readUInt32LE(central + 20);
  const uncompressedSize = archive.readUInt32LE(central + 24);
  const nameLength = archive.readUInt16LE(central + 28);
  const extraLength = archive.readUInt16LE(central + 30);
  const commentLength = archive.readUInt16LE(central + 32);
  const localOffset = archive.readUInt32LE(central + 42);
  const name = archive.toString('utf8', central + 46, central + 46 + nameLength);
  if (name !== 'backup/todolist.db' || (flags & 1) || method !== 0
    || compressedSize !== uncompressedSize || compressedSize === 0xffffffff
    || central + 46 + nameLength + extraLength + commentLength !== centralOffset + centralSize) {
    throw new Error('Invalid backup archive');
  }

  if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('Invalid backup archive');
  const localFlags = archive.readUInt16LE(localOffset + 6);
  const localMethod = archive.readUInt16LE(localOffset + 8);
  const localNameLength = archive.readUInt16LE(localOffset + 26);
  const localExtraLength = archive.readUInt16LE(localOffset + 28);
  const localName = archive.toString('utf8', localOffset + 30, localOffset + 30 + localNameLength);
  const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
  if ((localFlags & 1) || localMethod !== method || localName !== name
    || dataOffset + compressedSize > centralOffset) {
    throw new Error('Invalid backup archive');
  }

  const database = archive.subarray(dataOffset, dataOffset + compressedSize);
  if (crc32(database) !== expectedCrc) throw new Error('Backup archive checksum failed');
  return Buffer.from(database);
}

async function createBackup(db) {
  // Checkpoint first so committed WAL pages are persisted before the snapshot.
  db.pragma('wal_checkpoint(TRUNCATE)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todolist-backup-'));
  const snapshot = path.join(dir, 'todolist.db');
  try {
    await db.backup(snapshot);
    const database = fs.readFileSync(snapshot);
    return zip([
      { name: 'backup/todolist.db', data: database }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { createBackup, extractDatabase };