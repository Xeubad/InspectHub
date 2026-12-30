const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Inspection, InspectionItem, sequelize } = require('../models');
const controller = require('../controllers/inspectionController');
const { normalizeImagePath, parseImagePaths } = require('../utils/images');

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

test('inspection copy denies non-owners before creating a record', async (t) => {
  t.mock.method(Inspection, 'findByPk', async () => ({ createdBy: 1, items: [] }));
  const create = t.mock.method(Inspection, 'create', async () => ({ id: 2 }));
  t.mock.method(InspectionItem, 'bulkCreate', async () => {});
  const res = response();
  await controller.copyInspection({ params: { id: 1 }, user: { id: 2, role: 'engineer' } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(create.mock.callCount(), 0);
});

test('inspection copy still allows the owner and an administrator', async (t) => {
  t.mock.method(Inspection, 'findByPk', async () => ({ createdBy: 1, title: 'Test', items: [] }));
  const create = t.mock.method(Inspection, 'create', async () => ({ id: 3 }));
  t.mock.method(InspectionItem, 'bulkCreate', async () => {});
  for (const user of [{ id: 1, role: 'engineer' }, { id: 2, role: 'admin' }]) {
    const res = response();
    await controller.copyInspection({ params: { id: 1 }, user }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(create.mock.calls.at(-1).arguments[0].createdBy, user.id);
  }
});

test('new image values preserve valid legacy formats but reject paths outside uploads', () => {
  assert.equal(normalizeImagePath('uploads/photo.jpg'), '["uploads/photo.jpg"]');
  assert.equal(normalizeImagePath('["uploads/photo.jpg"]'), '["uploads/photo.jpg"]');
  assert.equal(normalizeImagePath(['uploads\\images\\photo.jpg']), '["uploads/images/photo.jpg"]');
  assert.equal(normalizeImagePath([]), null);
  assert.throws(() => normalizeImagePath(['other/photo.jpg']), { name: 'InvalidImagePathError' });
  assert.throws(() => normalizeImagePath([42]), { name: 'InvalidImagePathError' });
  assert.deepEqual(parseImagePaths('["uploads/photo.jpg","other/photo.jpg",42]'), ['uploads/photo.jpg']);
});

test('create and update reject invalid image paths before persisting any change', async t => {
  const create = t.mock.method(Inspection, 'create', assert.fail);
  const transaction = t.mock.method(sequelize, 'transaction', assert.fail);
  t.mock.method(Inspection, 'findByPk', async () => ({ createdBy: 1 }));
  for (const handler of [controller.createInspection, controller.updateInspection]) {
    const body = { title: 'Test', items: [{ imagePath: 'other/photo.jpg' }] };
    const res = response();
    await handler({ params: { id: 1 }, user: { id: 1 }, body }, res);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(create.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
});
