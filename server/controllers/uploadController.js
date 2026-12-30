const multer = require('multer');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { uploadDir } = require('../config');
const { resolveUploadFile } = require('../utils/uploadPaths');
const { parseImagePaths, removeOrphanImages } = require('../utils/images');
const imageType = require('../utils/imageType');
const sizeOf = require('image-size');

const readUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0, parts: 1 }
}).single('image');
let activeUploads = 0;

exports.uploadImage = async (req, res) => {
  // Bound memory use across concurrent multipart uploads, not just per file.
  if (activeUploads >= 8) return res.status(503).json({ message: '上传繁忙，请稍后重试' });
  activeUploads++;
  try {
    await new Promise((resolve, reject) => readUpload(req, res, err => err ? reject(err) : resolve()));
    if (!req.file) return res.status(400).json({ message: '请选择要上传的图片' });
    const type = imageType(req.file.buffer);
    if (!type) return res.status(400).json({ message: '只支持 JPG, PNG, GIF, WEBP 格式的图片' });

    try {
      const { width, height } = sizeOf(req.file.buffer);
      if (!width || !height) return res.status(400).json({ message: '图片尺寸无效' });
    } catch {
      return res.status(400).json({ message: '无法读取图片格式' });
    }

    const imagePath = `${uploadDir}/${randomUUID()}${type.ext}`;
    const filename = resolveUploadFile(imagePath, { createParents: true });
    if (!filename) throw new Error('上传目录不可用');
    const file = await fs.promises.open(filename, 'wx', 0o640);
    try {
      await file.writeFile(req.file.buffer);
      await file.close();
    } catch (error) {
      await file.close().catch(() => {});
      await fs.promises.unlink(filename).catch(cleanupError => console.error('上传清理失败:', cleanupError.message));
      throw error;
    }
    res.json({ message: '上传成功', path: imagePath, url: `/api/${imagePath}` });
  } catch (error) {
    if (error instanceof multer.MulterError) {
      return res.status(400).json({ message: error.code === 'LIMIT_FILE_SIZE' ? '文件大小不能超过10MB' : '无效的图片上传请求' });
    }
    console.error('Upload error:', error.message);
    if (!res.destroyed) res.status(500).json({ message: '图片上传失败' });
  } finally {
    activeUploads--;
  }
};

exports.getImage = async (req, res, next) => {
  let file;
  try {
    const filename = resolveUploadFile(`${uploadDir}/${req.params[0]}`);
    if (!filename) return res.sendStatus(404);
    file = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const header = Buffer.alloc(16);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const type = imageType(header.subarray(0, bytesRead));
    if (!type) return res.sendStatus(404);

    res.set({ 'Content-Type': type.mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    if (req.method === 'HEAD') return res.end();
    await pipeline(file.createReadStream(), res);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      if (error.code === 'ENOENT' || error.code === 'ELOOP') return res.sendStatus(404);
      return next(error);
    }
  } finally {
    if (file) await file.close().catch(error => console.error('关闭图片文件失败:', error.message));
  }
};

// 删除当前用户的所有巡检图片（保留仍被其他记录引用的文件）。
exports.deleteUserImages = async (req, res) => {
  try {
    const { Inspection, InspectionItem, sequelize } = require('../models');
    const { Op } = require('sequelize');
    const imagePaths = await sequelize.transaction(async (transaction) => {
      const inspections = await Inspection.findAll({
        where: { createdBy: req.user.id },
        include: [{ model: InspectionItem, as: 'items' }],
        transaction
      });
      const paths = inspections.flatMap(inspection => inspection.items.flatMap(item => parseImagePaths(item.imagePath)));
      await InspectionItem.update({ imagePath: null }, {
        where: { inspectionId: inspections.map(i => i.id), imagePath: { [Op.ne]: null } },
        transaction
      });
      return paths;
    });

    const { deleted, failed } = await removeOrphanImages(imagePaths);
    res.json({ message: '删除完成', deletedCount: deleted, failedCount: failed, totalImages: imagePaths.length });
  } catch (error) {
    console.error('Delete user images error:', error);
    res.status(500).json({ message: '删除图片失败' });
  }
};
