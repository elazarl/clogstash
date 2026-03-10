/**
 * setup.js
 * Downloads the Noto Sans Hebrew TTF font required for PDF generation.
 * Run this once before generating PDFs: node setup.js
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const FONTS_DIR = path.join(__dirname, 'fonts');
const FONT_FILE = path.join(FONTS_DIR, 'NotoSansHebrew-Regular.ttf');

// Noto Sans Hebrew from the official notofonts GitHub repository
const FONT_URL =
  'https://raw.githubusercontent.com/notofonts/hebrew/main/fonts/NotoSansHebrew/unhinted/ttf/NotoSansHebrew-Regular.ttf';

// System fallback fonts that include Hebrew glyphs (GNU FreeFont ships Hebrew)
const SYSTEM_FALLBACKS = [
  '/usr/share/fonts/truetype/freefont/FreeSans.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSerif.ttf',
  '/usr/local/share/fonts/FreeSans.ttf',
];

function download(url, dest, redirectCount = 0) {
  if (redirectCount > 5) {
    return Promise.reject(new Error('Too many redirects'));
  }

  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(dest);

    protocol
      .get(url, (response) => {
        // Follow redirects
        if (
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          file.close();
          fs.unlink(dest, () => {});
          download(response.headers.location, dest, redirectCount + 1)
            .then(resolve)
            .catch(reject);
          return;
        }

        if (response.statusCode !== 200) {
          file.close();
          fs.unlink(dest, () => {});
          reject(new Error(`HTTP ${response.statusCode} for ${url}`));
          return;
        }

        response.pipe(file);
        file.on('finish', () => {
          file.close(resolve);
        });
      })
      .on('error', (err) => {
        fs.unlink(dest, () => {});
        reject(err);
      });
  });
}

async function setup() {
  if (!fs.existsSync(FONTS_DIR)) {
    fs.mkdirSync(FONTS_DIR, { recursive: true });
  }

  if (fs.existsSync(FONT_FILE)) {
    console.log('✓ Font already present:', FONT_FILE);
    return;
  }

  console.log('Downloading Noto Sans Hebrew font...');
  console.log('  URL:', FONT_URL);

  try {
    await download(FONT_URL, FONT_FILE);
    const stats = fs.statSync(FONT_FILE);
    console.log(`✓ Font saved (${(stats.size / 1024).toFixed(1)} KB):`, FONT_FILE);
  } catch (err) {
    console.warn('⚠  Network download failed:', err.message);
    console.log('Trying system font fallbacks...');

    const fallback = SYSTEM_FALLBACKS.find((p) => fs.existsSync(p));
    if (fallback) {
      fs.copyFileSync(fallback, FONT_FILE);
      const stats = fs.statSync(FONT_FILE);
      console.log(`✓ Copied system font (${(stats.size / 1024).toFixed(1)} KB): ${fallback}`);
    } else {
      console.error('✗ No system Hebrew font found either.');
      console.error(
        'Manually place a Hebrew-capable TTF at:\n  ' + FONT_FILE +
        '\n\nSuggested source: https://fonts.google.com/noto/specimen/Noto+Sans+Hebrew'
      );
      process.exit(1);
    }
  }
}

setup();
