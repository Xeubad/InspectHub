const express = require('express');
const router = express.Router();
const backupController = require('../controllers/backupController');
const { auth, adminOnly } = require('../middleware/auth');

router.get('/export', auth, adminOnly, backupController.exportBackup);
router.post('/import', auth, adminOnly, backupController.importBackup);

module.exports = router;
