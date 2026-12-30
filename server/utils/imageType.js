const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Only recognize raster formats, using their bytes rather than the client's name or MIME.
function imageType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (buffer.subarray(0, 8).equals(pngSignature)) return { ext: '.png', mime: 'image/png' };
  const gif = buffer.toString('latin1', 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return { ext: '.gif', mime: 'image/gif' };
  if (buffer.length >= 16 && buffer.toString('latin1', 0, 4) === 'RIFF' &&
      buffer.toString('latin1', 8, 12) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(buffer.toString('latin1', 12, 16))) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

module.exports = imageType;
