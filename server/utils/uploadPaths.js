const fs = require('node:fs');
const path = require('node:path');
const { uploadDir } = require('../config');

const uploadRoot = path.resolve(__dirname, '..', uploadDir);

function canonicalUploadPath(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\\/g, '/');
  const [prefix, ...segments] = normalized.split('/');
  if (prefix !== uploadDir || !segments.length || segments.length > 16 || segments.some(segment =>
    !segment || Buffer.byteLength(segment) > 255 || segment.startsWith('.') || /[. ]$/.test(segment) ||
    /[<>:"|?*\x00-\x1f\x7f]/.test(segment) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment)
  )) return null;
  return normalized;
}

// Check each component, not just the lexical prefix: an old on-disk symlink
// must not cause reads or deletes outside the application's upload directory.
function resolveUploadFile(value, { root = uploadRoot, createParents = false } = {}) {
  const canonical = canonicalUploadPath(value);
  if (!canonical) return null;
  const segments = canonical.split('/').slice(1);
  let current = root;
  try {
    for (const segment of segments) {
      if (createParents && !fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o750 });
      if (!fs.lstatSync(current).isDirectory()) return null;
      current = path.join(current, segment);
    }
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat ? !stat.isFile() : !createParents) return null;
    return current;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

module.exports = { uploadRoot, canonicalUploadPath, resolveUploadFile };
