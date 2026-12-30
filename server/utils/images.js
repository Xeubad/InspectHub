const fs = require('fs');
const { InspectionItem } = require('../models');
const { Op } = require('sequelize');
const { canonicalUploadPath, resolveUploadFile } = require('./uploadPaths');

class InvalidImagePathError extends Error {
  constructor() {
    super('图片路径必须位于 uploads/ 内');
    this.name = 'InvalidImagePathError';
  }
}

/**
 * 从 imagePath 字段解析出图片路径数组。
 * 兼容三种历史格式：JSON 数组字符串 / 单个路径字符串 / null
 */
function readImagePaths(imagePath) {
  if (imagePath == null || imagePath === '') return [];
  if (typeof imagePath === 'string') {
    const original = imagePath;
    try { imagePath = JSON.parse(imagePath); } catch { imagePath = original; }
  }
  if (imagePath === null) return [];
  return Array.isArray(imagePath) ? imagePath : [imagePath];
}

function parseImagePaths(imagePath) {
  return readImagePaths(imagePath).map(canonicalUploadPath).filter(Boolean);
}

function normalizeImagePath(imagePath) {
  const paths = readImagePaths(imagePath).map(canonicalUploadPath);
  if (paths.includes(null)) throw new InvalidImagePathError();
  return paths.length ? JSON.stringify(paths) : null;
}

/**
 * 删除不再被任何巡检项引用的图片文件。
 * paths: 候选图片路径数组（uploads/xxx 格式）
 * 复制记录会共享同一图片路径，删除前必须全表确认无引用。
 */
async function removeOrphanImages(paths) {
  let deleted = 0;
  let failed = 0;
  for (const candidate of new Set(paths)) {
    try {
      if (!resolveUploadFile(candidate)) continue;
      // 用文件名保守地匹配旧记录：兼容 JSON、Windows 分隔符与复制共享。
      const filename = canonicalUploadPath(candidate).split('/').at(-1);
      const refs = await InspectionItem.count({
        where: { imagePath: { [Op.like]: `%${filename}%` } }
      });
      if (refs > 0) continue;

      const fullPath = resolveUploadFile(candidate);
      if (fullPath) {
        fs.unlinkSync(fullPath);
        deleted++;
      }
    } catch (err) {
      console.error('清理图片失败:', err.message);
      failed++;
    }
  }
  return { deleted, failed };
}

module.exports = { InvalidImagePathError, normalizeImagePath, parseImagePaths, removeOrphanImages };
