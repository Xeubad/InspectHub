const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');
const { uploadDir } = require('../config');
const { canonicalUploadPath } = require('./uploadPaths');

const MAX_BACKUP_BYTES = 500 * 1024 * 1024;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const DB_EXPORT_FILE = 'database_export.json';

class InvalidBackupError extends Error {}

async function extractBackup(zipPath, destination, maxExpandedBytes = MAX_BACKUP_BYTES) {
  maxExpandedBytes = Math.min(MAX_BACKUP_BYTES, maxExpandedBytes);
  const images = [];
  let zip;
  try {
    zip = await yauzl.openPromise(zipPath, { autoClose: false, strictFileNames: true, validateEntrySizes: true });
    if (zip.entryCount > MAX_ENTRIES) throw new InvalidBackupError('备份包含过多文件');
    let totalBytes = 0;
    let foundDatabase = false;
    const names = new Set();
    for await (const entry of zip.eachEntry()) {
      const directory = entry.fileName.endsWith('/');
      const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      const expectedMode = directory ? 0o040000 : 0o100000;
      if ((mode && mode !== expectedMode) || (entry.externalFileAttributes & 0x400)) {
        throw new InvalidBackupError('备份只允许普通文件和目录');
      }
      // Older exports included the repository's placeholder file.
      if (!directory && name === `${uploadDir}/.gitkeep`) continue;
      const allowed = directory ? name === uploadDir : name === DB_EXPORT_FILE;
      if (!allowed && !canonicalUploadPath(name)) {
        throw new InvalidBackupError('备份包含不允许的文件路径');
      }
      const key = name.normalize('NFC').toLowerCase();
      if (names.has(key)) throw new InvalidBackupError('备份包含重复路径');
      names.add(key);
      if (entry.uncompressedSize > maxExpandedBytes - totalBytes ||
          (name === DB_EXPORT_FILE && entry.uncompressedSize > MAX_JSON_BYTES) ||
          (directory && entry.uncompressedSize !== 0)) {
        throw new InvalidBackupError('备份解压大小超过限制');
      }
      totalBytes += entry.uncompressedSize;
      if (directory) continue;

      // The destination is newly created and private; only regular files are
      // written, exclusively, via streams that verify their declared sizes.
      const filename = path.join(destination, ...name.split('/'));
      await fs.promises.mkdir(path.dirname(filename), { recursive: true });
      const input = await zip.openReadStreamPromise(entry);
      await pipeline(input, fs.createWriteStream(filename, { flags: 'wx', mode: 0o600 }));
      if (name === DB_EXPORT_FILE) foundDatabase = true;
      else images.push(name);
    }
    if (!foundDatabase) throw new InvalidBackupError('备份包中缺少 database_export.json');
    return images;
  } catch (error) {
    if (error instanceof InvalidBackupError) throw error;
    if (['ENOSPC', 'EACCES', 'EIO', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    throw new InvalidBackupError('无效的 ZIP 备份', { cause: error });
  } finally {
    if (zip) zip.close();
  }
}

module.exports = { extractBackup, InvalidBackupError, DB_EXPORT_FILE, MAX_BACKUP_BYTES };
