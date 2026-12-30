const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const archiver = require('archiver');
const { extractBackup, InvalidBackupError } = require('../utils/backupArchive');
const paths = require('../utils/uploadPaths');
const { User, Template, Inspection, InspectionItem, sequelize } = require('../models');
const auth = require('../middleware/auth');

async function sandbox(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inspecthub-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('file resolution accepts regular files only and never follows symlinks', async t => {
  const root = await sandbox(t);
  const filename = paths.resolveUploadFile('uploads/images/a.png', { root, createParents: true });
  await fs.writeFile(filename, 'a');
  assert.equal(paths.resolveUploadFile('uploads/images/a.png', { root }), filename);
  assert.equal(paths.resolveUploadFile('uploads/images', { root }), null);
  assert.equal(paths.resolveUploadFile('uploads/../a.png', { root }), null);
  await fs.symlink(path.dirname(filename), path.join(root, 'alias'), 'junction');
  assert.equal(paths.resolveUploadFile('uploads/alias/a.png', { root }), null);
});

test('backup enforces expanded size, allowed entries and regular file types', async t => {
  const root = await sandbox(t);
  for (const kind of ['size', 'scope', 'link']) {
    const filename = path.join(root, kind + '.zip');
    const zip = archiver('zip');
    const written = pipeline(zip, require('node:fs').createWriteStream(filename));
    zip.append('{}', { name: 'database_export.json' });
    if (kind === 'scope') zip.append('unknown', { name: 'other.txt' });
    if (kind === 'link') zip.symlink('uploads/alias', 'photo.png');
    await zip.finalize();
    await written;
    await assert.rejects(extractBackup(filename, path.join(root, kind), kind === 'size' ? 1 : undefined), InvalidBackupError);
  }
});

test('auth does not accept query parameters as credentials', async () => {
  let status;
  const response = { status(code) { status = code; return this; }, json(body) { this.body = body; } };
  await auth.auth({ header: () => undefined, query: { token: 'unused' } }, response, assert.fail);
  assert.equal(status, 401);
  assert.equal(response.body.message, '请先登录');
});

test('local routes: upload, preview, backup, cleanup and shared references', async t => {
  const root = await sandbox(t);
  // Run the real routes with isolated storage, stubbed database and a test identity.
  const resolve = paths.resolveUploadFile;
  const oldRoot = paths.uploadRoot;
  paths.uploadRoot = root;
  t.after(() => { paths.uploadRoot = oldRoot; });
  t.mock.method(paths, 'resolveUploadFile', (name, options) => resolve(name, { ...options, root }));
  const identity = { id: 1, role: 'engineer' };
  t.mock.method(auth, 'auth', (req, res, next) => { req.user = identity; next(); });
  const transaction = t.mock.method(sequelize, 'transaction', async callback => callback({}));
  for (const model of [User, Template, Inspection]) t.mock.method(model, 'findAll', async () => []);
  const workDirs = [];
  const mkdtemp = fs.mkdtemp;
  t.mock.method(fs, 'mkdtemp', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'inspecthub-import-'));
    workDirs.push(directory);
    return directory;
  });
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  function post(url, field, bytes, filename) {
    const body = new FormData();
    body.append(field, new Blob([bytes]), filename);
    return fetch(base + url, { method: 'POST', body });
  }

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  assert.equal((await post('/upload', 'image', 'not an image', 'wrong.png')).status, 400);
  assert.deepEqual(await fs.readdir(root), []);
  const uploaded = await post('/upload', 'image', png, 'photo.dat');
  assert.equal(uploaded.status, 200);
  const { path: name } = await uploaded.json();
  assert.match(name, /^uploads\/[a-f0-9-]+\.png$/);
  const preview = await fetch(`${base}/${name}`);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);

  assert.equal((await fetch(base + '/backup/export')).status, 403);
  assert.equal((await post('/backup/import', 'file', '', 'backup.zip')).status, 403);
  assert.equal(workDirs.length, 0);
  identity.role = 'admin';
  const invalid = await post('/backup/import', 'file', 'invalid', 'backup.zip');
  assert.equal(invalid.status, 400);
  assert.equal(transaction.mock.callCount(), 0);
  assert.equal(workDirs.length, 1);
  await assert.rejects(fs.stat(workDirs[0]), { code: 'ENOENT' });

  const exported = await fetch(base + '/backup/export');
  assert.equal(exported.status, 200);
  const bytes = await exported.arrayBuffer();
  const file = resolve(name, { root });
  await fs.unlink(file);
  const imported = await post('/backup/import', 'file', bytes, 'backup.zip');
  assert.equal(imported.status, 200);
  assert.deepEqual(await fs.readFile(file), png);
  await assert.rejects(fs.stat(workDirs[1]), { code: 'ENOENT' });

  identity.role = 'engineer';
  Inspection.findAll.mock.mockImplementation(async () => [{ id: 3, items: [{ imagePath: JSON.stringify([name]) }] }]);
  const clear = t.mock.method(InspectionItem, 'update', async () => [1]);
  let references = 1;
  t.mock.method(InspectionItem, 'count', async () => references);
  const deleted = await fetch(base + '/upload/user-images', { method: 'DELETE' });
  assert.equal((await deleted.json()).deletedCount, 0);
  assert.equal(Inspection.findAll.mock.calls.at(-1).arguments[0].where.createdBy, identity.id);
  assert.deepEqual(clear.mock.calls[0].arguments[1].where.inspectionId, [3]);
  assert.deepEqual(await fs.readFile(file), png);
  const { removeOrphanImages } = require('../utils/images');
  references = 0;
  assert.equal((await removeOrphanImages([name])).deleted, 1);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});
