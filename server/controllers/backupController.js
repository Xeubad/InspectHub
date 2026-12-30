const { Template, TemplateItem, Inspection, InspectionItem, User, sequelize } = require('../models');
const archiver = require('archiver');
const { extractBackup, InvalidBackupError, DB_EXPORT_FILE, MAX_BACKUP_BYTES } = require('../utils/backupArchive');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { uploadDir } = require('../config');
const { uploadRoot, resolveUploadFile } = require('../utils/uploadPaths');
const { InvalidImagePathError, normalizeImagePath } = require('../utils/images');

const tempDir = path.join(__dirname, '..', 'temp_backup');
let importing = false;

// Keep headroom for the filesystem even on small volumes. The final copy may
// share a filesystem with the staged files, so reserve room for both.
async function diskBudget(directory) {
  // statfs is available since Node 18.15; older runtimes still enforce hard caps.
  if (!fs.promises.statfs) return Infinity;
  const { bavail, bsize } = await fs.promises.statfs(directory);
  const available = bavail * bsize - 64 * 1024 * 1024;
  if (available <= 0) throw new InvalidBackupError('备份导入磁盘空间不足');
  return available;
}

async function readBackup(req, res, workDir) {
  const fileSize = Math.min(MAX_BACKUP_BYTES, await diskBudget(workDir));
  const upload = multer({
    dest: workDir,
    limits: { fileSize, files: 1, fields: 0, parts: 1 }
  }).single('file');
  await new Promise((resolve, reject) => upload(req, res, err => err ? reject(err) : resolve()));
  if (!req.file) throw new InvalidBackupError('请上传备份文件');

  const extractPath = path.join(workDir, 'extracted');
  await fs.promises.mkdir(extractPath, { mode: 0o700 });
  const root = await fs.promises.lstat(uploadRoot).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (root && !root.isDirectory()) throw new InvalidBackupError('上传目录不可用');
  const expandedLimit = Math.min(Math.floor(await diskBudget(workDir) / 2),
    await diskBudget(root ? uploadRoot : path.dirname(uploadRoot)));
  const images = await extractBackup(req.file.path, extractPath, expandedLimit);
  const json = await fs.promises.readFile(path.join(extractPath, DB_EXPORT_FILE), 'utf8');
  let dbData;
  try {
    dbData = JSON.parse(json);
  } catch {
    throw new InvalidBackupError('解析 database_export.json 失败');
  }
  if (!dbData || typeof dbData !== 'object' || Array.isArray(dbData) ||
      !['users', 'templates', 'inspections'].every(key => Array.isArray(dbData[key] ?? []))) {
    throw new InvalidBackupError('备份数据格式不正确');
  }
  return { dbData, extractPath, images };
}

exports.exportBackup = async (req, res) => {
  try {
    // 创建一个 archiver 实例
    const archive = archiver('zip', {
      zlib: { level: 9 } // 设置压缩级别
    });

    // 设置响应头，告诉浏览器这是一个文件下载
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.attachment(`backup-${timestamp}.zip`);

    // 将压缩包流式传输到响应对象
    archive.on('error', error => res.destroy(error));
    archive.pipe(res);

    // 1. 导出数据库数据
    // 注意：包含密码 hash（bcrypt），用于完整恢复；请妥善保管备份包
    const users = await User.findAll();
    const templates = await Template.findAll({ include: [{ model: TemplateItem, as: 'items' }] });
    const inspections = await Inspection.findAll({ include: [{ model: InspectionItem, as: 'items' }] });

    const dbData = {
      users,
      templates,
      inspections,
      exportTime: new Date().toISOString(),
      version: '1.0.0'
    };

    archive.append(JSON.stringify(dbData, null, 2), { name: DB_EXPORT_FILE });

    // 2. 导出图片文件
    if (fs.lstatSync(uploadRoot, { throwIfNoEntry: false })?.isDirectory()) {
      archive.directory(uploadRoot, uploadDir, entry => {
        const name = `${uploadDir}/${entry.name}`;
        return entry.stats.isFile() && resolveUploadFile(name) ? entry : false;
      });
    }

    // 完成压缩并结束响应
    await archive.finalize();

  } catch (error) {
    console.error('Backup export error:', error);
    if (!res.headersSent) {
      res.status(500).json({ message: '生成备份失败' });
    }
  }
};

// 路由在解析 multipart 之前检查管理员权限；每个进程只允许一个导入。
exports.importBackup = async (req, res) => {
  if (importing) return res.status(409).json({ message: '已有备份正在导入' });
  importing = true;
  let workDir;
  let failure;
  const copied = [];
  try {
    await fs.promises.mkdir(tempDir, { recursive: true, mode: 0o700 });
    if (!(await fs.promises.lstat(tempDir)).isDirectory()) throw new Error('临时目录不可用');
    workDir = await fs.promises.mkdtemp(path.join(tempDir, 'import-'));
    const { dbData, extractPath, images } = await readBackup(req, res, workDir);

    // 恢复数据库时同时校验每一条图片路径。
    await sequelize.transaction(async (t) => {
      // A. 恢复用户（密码 hash 随备份恢复，恢复后可直接用原密码登录）
      // hooks:false 跳过 beforeCreate 钩子，避免已 hash 的密码被二次 hash
      const userMap = Object.create(null);
      for (const u of dbData.users || []) {
        const [user] = await User.findOrCreate({
          where: { username: u.username },
          defaults: {
            // 备份包无密码 hash 时（旧版备份）回退为随机密码
            password: u.password || bcrypt.hashSync(require('crypto').randomBytes(24).toString('base64url'), 10),
            role: (u.role === 'admin' || u.role === 'engineer') ? u.role : 'engineer'
          },
          hooks: false,
          transaction: t
        });
        userMap[u.id] = user.id;
      }

      // B. 恢复模板
      const templateMap = Object.create(null);
      for (const tmpl of dbData.templates || []) {
        const newTmpl = await Template.create({
          name: `${tmpl.name} (恢复_${new Date().toLocaleDateString()})`,
          description: tmpl.description,
          createdBy: userMap[tmpl.createdBy] || req.user.id
        }, { transaction: t });
        templateMap[tmpl.id] = newTmpl.id;

        if (tmpl.items && tmpl.items.length > 0) {
          const itemsToCreate = tmpl.items.map(item => ({
            templateId: newTmpl.id,
            name: item.name,
            description: item.description,
            sortOrder: item.sortOrder,
            level: item.level,
            code: item.code,
            isGroup: !!item.isGroup,
            isDynamic: !!item.isDynamic
          }));
          await TemplateItem.bulkCreate(itemsToCreate, { transaction: t });
        }
      }

      // C. 恢复巡检记录
      for (const ins of dbData.inspections || []) {
        const newIns = await Inspection.create({
          templateId: templateMap[ins.templateId] || null,
          title: ins.title,
          status: ins.status,
          inspectionTime: ins.inspectionTime,
          createdBy: userMap[ins.createdBy] || req.user.id
        }, { transaction: t });

        if (ins.items && ins.items.length > 0) {
          const insItemsToCreate = ins.items.map(item => {
            return {
              inspectionId: newIns.id,
              name: item.name,
              result: item.result,
              imagePath: normalizeImagePath(item.imagePath),
              sortOrder: item.sortOrder,
              isCustom: !!item.isCustom,
              isGroup: !!item.isGroup,
              isDynamic: !!item.isDynamic,
              isUpdated: item.isUpdated !== undefined ? !!item.isUpdated : true,
              level: item.level,
              code: item.code
            };
          });
          await InspectionItem.bulkCreate(insItemsToCreate, { transaction: t });
        }
      }

      // 只恢复普通文件，不跟随目标目录中的链接，也不覆盖同名图片。
      for (const name of images) {
        const dest = resolveUploadFile(name, { createParents: true });
        if (!dest) throw new InvalidBackupError('无法恢复备份图片路径');
        try {
          await fs.promises.copyFile(path.join(extractPath, name), dest, fs.constants.COPYFILE_EXCL);
          copied.push(dest);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
    });
  } catch (error) {
    for (const dest of copied) {
      await fs.promises.unlink(dest).catch(err => console.error('清理恢复图片失败:', err.message));
    }
    failure = error;
  } finally {
    if (workDir) {
      await fs.promises.rm(workDir, { recursive: true, force: true, maxRetries: 3 })
        .catch(err => console.error('清理临时备份失败:', err.message));
    }
    importing = false;
  }
  if (res.destroyed) return;
  if (failure instanceof InvalidBackupError || failure instanceof InvalidImagePathError) {
    return res.status(400).json({ message: failure.message });
  }
  if (failure instanceof multer.MulterError) {
    return res.status(400).json({ message: '请上传一个不超过 500MB 的备份文件' });
  }
  if (failure) {
    console.error('Import backup error:', failure.message);
    return res.status(500).json({ message: '导入备份失败' });
  }
  res.json({ message: '数据导入成功' });
};
