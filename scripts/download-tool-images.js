#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { downloadImageToPublic } = require('../lib/image-downloader');

const ROOT_DIR = path.resolve(__dirname, '..');
const IMAGES_DIR = path.join(ROOT_DIR, 'public', 'images');
const CATALOG_PATH = path.join(ROOT_DIR, 'data', 'catalog.json');
const OVERRIDES_PATH = path.join(ROOT_DIR, 'data', 'product-overrides.json');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    }
  }
  return args;
}

function printUsage() {
  console.log(`
ToolDesk Image Downloader CLI

Usage:
  node scripts/download-tool-images.js --id <productId> --url <imageUrl> [--name <filename>]
  node scripts/download-tool-images.js --file <mapping.json>
  node scripts/download-tool-images.js --brands <brand-mapping.json>

Options:
  --id      Product ID in data/catalog.json to update in data/product-overrides.json
  --url     http(s):// image URL to download as .jpg into public/images/
  --name    Optional custom output filename base (e.g. tool-canva)
  --file    Path to a JSON mapping file:
              { "<productIdOrSlug>": "<imageUrl>", ... }
            or [{ "id": "<productId>", "url": "<imageUrl>", "filename": "..." }]
  --brands  Path to a JSON array of brand rules:
              [{ "slug": "chatgpt", "keywords": ["chatgpt", "gpt"], "url": "https://..." }]
`);
}

async function readJson(filePath, fallback) {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.file && !args.brands && (!args.id || !args.url))) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const catalog = await readJson(CATALOG_PATH, []);
  const catalogIds = new Set(Array.isArray(catalog) ? catalog.map((p) => p.id) : []);
  const overrides = await readJson(OVERRIDES_PATH, {});

  if (args.brands) {
    const brandMapPath = path.resolve(process.cwd(), args.brands);
    const brandRules = await readJson(brandMapPath, null);
    if (!Array.isArray(brandRules)) {
      throw new Error(`Brand mapping file must be a JSON array: ${brandMapPath}`);
    }

    const downloaded = [];
    const skipped = [];
    const assignedIds = new Set();

    for (const rule of brandRules) {
      if (!rule || !rule.slug || !rule.url || !Array.isArray(rule.keywords)) continue;
      const filenameBase = rule.filename || `brand-${rule.slug}`;

      try {
        const result = await downloadImageToPublic({
          url: rule.url,
          filenameBase,
          imagesDir: IMAGES_DIR,
        });

        let linkedCount = 0;
        for (const product of catalog) {
          if (assignedIds.has(product.id)) continue;
          const lowerName = String(product.name || '').toLowerCase();
          if (rule.keywords.some((kw) => lowerName.includes(String(kw).toLowerCase()))) {
            assignedIds.add(product.id);
            const existing = overrides[product.id] || {};
            if (!existing.customImage) {
              overrides[product.id] = {
                ...existing,
                customImage: result.publicPath,
              };
            }
            linkedCount += 1;
          }
        }

        downloaded.push({
          slug: rule.slug,
          publicPath: result.publicPath,
          bytes: result.bytes,
          linkedCount,
        });
      } catch (err) {
        skipped.push({
          slug: rule.slug,
          url: rule.url,
          reason: err.message,
        });
      }
    }

    await fs.promises.mkdir(path.dirname(OVERRIDES_PATH), { recursive: true });
    await fs.promises.writeFile(OVERRIDES_PATH, `${JSON.stringify(overrides, null, 2)}\n`, 'utf8');

    console.log('\n=== Download Summary ===');
    console.log(`Downloaded (${downloaded.length}):`);
    for (const item of downloaded) {
      console.log(`  [OK] ${item.slug} -> ${item.publicPath} (${item.bytes} bytes, ${item.linkedCount} matching products linked)`);
    }
    console.log(`Skipped (${skipped.length}):`);
    for (const item of skipped) {
      console.log(`  [SKIP] ${item.slug} (${item.url}) -> ${item.reason}`);
    }
    return;
  }

  const tasks = [];

  if (args.file) {
    const mappingPath = path.resolve(process.cwd(), args.file);
    const mapping = await readJson(mappingPath, null);
    if (!mapping || typeof mapping !== 'object') {
      throw new Error(`Invalid mapping JSON in ${mappingPath}`);
    }

    if (Array.isArray(mapping)) {
      for (const entry of mapping) {
        if (!entry || !entry.url) continue;
        const id = entry.id || entry.productId || null;
        const filenameBase = entry.filename || (id ? `tool-${id}` : 'tool-image');
        tasks.push({ id, url: entry.url, filenameBase });
      }
    } else {
      for (const [key, val] of Object.entries(mapping)) {
        const url = typeof val === 'string' ? val : val && val.url;
        if (!url) continue;
        const filenameBase = (typeof val === 'object' && val.filename) || (catalogIds.has(key) ? `tool-${key}` : key);
        const id = catalogIds.has(key) ? key : (typeof val === 'object' && val.id) || null;
        tasks.push({ id, url, filenameBase });
      }
    }
  } else {
    tasks.push({
      id: args.id,
      url: args.url,
      filenameBase: args.name || `tool-${args.id}`,
    });
  }

  let successCount = 0;
  for (const task of tasks) {
    try {
      const result = await downloadImageToPublic({
        url: task.url,
        filenameBase: task.filenameBase,
        imagesDir: IMAGES_DIR,
      });

      if (task.id) {
        overrides[task.id] = {
          ...(overrides[task.id] || {}),
          customImage: result.publicPath,
        };
      }
      successCount += 1;
      console.log(`Saved ${result.publicPath} (${result.bytes} bytes)${task.id ? ` -> linked to ${task.id}` : ''}`);
    } catch (err) {
      console.error(`Failed for ${task.id || task.filenameBase}: ${err.message}`);
    }
  }

  await fs.promises.mkdir(path.dirname(OVERRIDES_PATH), { recursive: true });
  await fs.promises.writeFile(OVERRIDES_PATH, `${JSON.stringify(overrides, null, 2)}\n`, 'utf8');

  if (successCount === 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
