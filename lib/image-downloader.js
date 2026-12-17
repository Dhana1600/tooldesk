const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const os = require('os');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Sanitize a base filename into a safe `.jpg` filename without path segments.
 * @param {string} rawBase
 * @returns {string}
 */
function sanitizeJpgFilename(rawBase) {
  const withoutExt = String(rawBase || '')
    .trim()
    .replace(/\.(jpe?g|png|webp|gif)$/i, '');

  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);

  return `${slug || 'tool-image'}.jpg`;
}

/**
 * Detect image container from magic bytes.
 * @param {Buffer} buf
 * @returns {'jpeg'|'png'|'gif'|'webp'|null}
 */
function detectImageMagic(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'webp';
  }
  return null;
}

/**
 * Convert a PNG/GIF buffer to JPEG on Windows via System.Drawing if needed.
 * @param {Buffer} inputBuf
 * @returns {Promise<Buffer>}
 */
function convertToJpegIfSupported(inputBuf) {
  const magic = detectImageMagic(inputBuf);
  if (magic === 'jpeg') {
    return Promise.resolve(inputBuf);
  }
  if (process.platform !== 'win32' || (magic !== 'png' && magic !== 'gif')) {
    return Promise.resolve(inputBuf);
  }

  const tmpDir = os.tmpdir();
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const tmpIn = path.join(tmpDir, `td-in-${stamp}.${magic}`);
  const tmpOut = path.join(tmpDir, `td-out-${stamp}.jpg`);

  const psScript = `
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($env:TD_IMG_IN)
try {
  $bmp = New-Object System.Drawing.Bitmap($img.Width, $img.Height)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::White)
  $g.DrawImage($img, 0, 0, $img.Width, $img.Height)
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, 90L)
  $bmp.Save($env:TD_IMG_OUT, $codec, $ep)
  $g.Dispose(); $bmp.Dispose()
} finally {
  $img.Dispose()
}
`;

  return fs.promises
    .writeFile(tmpIn, inputBuf)
    .then(
      () =>
        new Promise((resolve, reject) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
            {
              timeout: 10000,
              env: { ...process.env, TD_IMG_IN: tmpIn, TD_IMG_OUT: tmpOut },
            },
            (err) => (err ? reject(err) : resolve())
          );
        })
    )
    .then(() => fs.promises.readFile(tmpOut))
    .catch(() => inputBuf)
    .finally(async () => {
      await fs.promises.unlink(tmpIn).catch(() => {});
      await fs.promises.unlink(tmpOut).catch(() => {});
    });
}

/**
 * Download an image from http(s) URL and save it safely inside public/images as `.jpg`.
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} opts.filenameBase
 * @param {string} opts.imagesDir
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{filename: string, publicPath: string, filePath: string, bytes: number}>}
 */
async function downloadImageToPublic({
  url,
  filenameBase,
  imagesDir,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error('Image URL is required.');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url.trim());
  } catch (_err) {
    throw new Error('Invalid image URL.');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only http:// and https:// image URLs are allowed.');
  }

  const resolvedDir = path.resolve(imagesDir);
  const filename = sanitizeJpgFilename(filenameBase);
  const targetPath = path.resolve(resolvedDir, filename);

  if (!targetPath.startsWith(resolvedDir + path.sep)) {
    throw new Error('Resolved image path escapes target directory.');
  }

  const response = await fetch(parsedUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'image/*,*/*;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch image (HTTP ${response.status}).`);
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const isImageHeader = contentType.startsWith('image/');
  const isGenericStream = contentType === '' || contentType.startsWith('application/octet-stream');

  if (!isImageHeader && !isGenericStream) {
    throw new Error(`URL did not return an image (Content-Type: ${contentType || 'unknown'}).`);
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Image exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }

  if (!response.body) {
    throw new Error('Empty response body from image URL.');
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Image exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    }
    chunks.push(Buffer.from(value));
  }

  const rawBuffer = Buffer.concat(chunks, totalBytes);
  if (rawBuffer.length === 0) {
    throw new Error('Downloaded image is empty.');
  }

  const magic = detectImageMagic(rawBuffer);
  if (!magic) {
    throw new Error('Downloaded file does not have valid image magic bytes (JPEG/PNG/GIF/WebP).');
  }

  const finalBuffer = await convertToJpegIfSupported(rawBuffer);
  await fs.promises.mkdir(resolvedDir, { recursive: true });
  await fs.promises.writeFile(targetPath, finalBuffer);

  return {
    filename,
    publicPath: `/images/${filename}`,
    filePath: targetPath,
    bytes: finalBuffer.length,
  };
}

module.exports = {
  sanitizeJpgFilename,
  detectImageMagic,
  downloadImageToPublic,
};
