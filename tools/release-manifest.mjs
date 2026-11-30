#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Compute byte size and base64-encoded SHA-512 digest for a release artefact,
 * matching the format electron-builder writes to latest-mac.yml.
 */
export async function hashFile(filePath) {
  const { size } = statSync(filePath);
  const hash = createHash('sha512');
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolvePromise);
    stream.on('error', reject);
  });
  return { size, sha512: hash.digest('base64') };
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseManifest(manifestText) {
  const eol = manifestText.includes('\r\n') ? '\r\n' : '\n';
  const lines = manifestText.split(/\r?\n/);
  const files = [];
  let inFiles = false;
  let currentItem = null;
  let topPath = null;
  let topSha512 = null;
  let topSha512Line = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!inFiles) {
      if (/^files:\s*$/.test(line)) {
        inFiles = true;
        continue;
      }
      const pathMatch = line.match(/^path:\s*(.+?)\s*$/);
      if (pathMatch) {
        topPath = unquoteYamlScalar(pathMatch[1]);
        continue;
      }
      const shaMatch = line.match(/^sha512:\s*(.+?)\s*$/);
      if (shaMatch) {
        topSha512 = unquoteYamlScalar(shaMatch[1]);
        topSha512Line = i;
      }
      continue;
    }

    if (/^\S/.test(line)) {
      inFiles = false;
      currentItem = null;
      i -= 1;
      continue;
    }

    if (/^\s*-\s+/.test(line)) {
      currentItem = {
        url: null,
        sha512: null,
        sha512Line: -1,
        size: null,
        sizeLine: -1,
      };
      files.push(currentItem);
      const afterDash = line.replace(/^\s*-\s+/, '');
      assignItemField(currentItem, afterDash, i);
      continue;
    }

    if (currentItem) {
      assignItemField(currentItem, line.trim(), i);
    }
  }

  return { eol, lines, files, topPath, topSha512, topSha512Line };
}

function assignItemField(item, expr, lineIndex) {
  const urlMatch = expr.match(/^url:\s*(.+?)\s*$/);
  if (urlMatch) {
    item.url = unquoteYamlScalar(urlMatch[1]);
    return;
  }
  const shaMatch = expr.match(/^sha512:\s*(.+?)\s*$/);
  if (shaMatch) {
    item.sha512 = unquoteYamlScalar(shaMatch[1]);
    item.sha512Line = lineIndex;
    return;
  }
  const sizeMatch = expr.match(/^size:\s*(\d+)\s*$/);
  if (sizeMatch) {
    item.size = Number(sizeMatch[1]);
    item.sizeLine = lineIndex;
  }
}

/**
 * Update the sha512 and size of a named artefact entry in latest-mac.yml,
 * preserving all other entries, formatting, and metadata fields.
 */
export function updateManifestEntry(manifestText, fileName, { sha512, size }) {
  const parsed = parseManifest(manifestText);
  const item = parsed.files.find((entry) => entry.url === fileName);
  if (!item) {
    throw new Error(`Manifest does not contain a files entry for "${fileName}".`);
  }
  if (item.sha512Line === -1 || item.sizeLine === -1) {
    throw new Error(`Manifest entry for "${fileName}" is missing sha512 or size.`);
  }

  parsed.lines[item.sha512Line] = parsed.lines[item.sha512Line].replace(
    /^(\s*(?:-\s+)?sha512:\s*).*$/,
    `$1${sha512}`,
  );
  parsed.lines[item.sizeLine] = parsed.lines[item.sizeLine].replace(
    /^(\s*(?:-\s+)?size:\s*).*$/,
    `$1${size}`,
  );

  if (parsed.topPath === fileName && parsed.topSha512Line !== -1) {
    parsed.lines[parsed.topSha512Line] = parsed.lines[parsed.topSha512Line].replace(
      /^(sha512:\s*).*$/,
      `$1${sha512}`,
    );
  }

  return parsed.lines.join(parsed.eol);
}

/**
 * Verify that the manifest entry for fileName matches the given sha512 and size.
 */
export function verifyManifestEntry(manifestText, fileName, { sha512, size }) {
  const parsed = parseManifest(manifestText);
  const item = parsed.files.find((entry) => entry.url === fileName);
  if (!item) {
    throw new Error(`Manifest does not contain a files entry for "${fileName}".`);
  }
  if (item.size !== size) {
    throw new Error(
      `Manifest size mismatch for "${fileName}": manifest has ${item.size}, disk has ${size}.`,
    );
  }
  if (item.sha512 !== sha512) {
    throw new Error(
      `Manifest sha512 mismatch for "${fileName}": manifest has ${item.sha512}, disk has ${sha512}.`,
    );
  }
  if (parsed.topPath === fileName && parsed.topSha512 !== sha512) {
    throw new Error(
      `Manifest top-level sha512 mismatch for "${fileName}": manifest has ${parsed.topSha512}, disk has ${sha512}.`,
    );
  }
}

export async function updateManifestFromFile(manifestPath, filePath) {
  const manifestText = readFileSync(manifestPath, 'utf8');
  const digest = await hashFile(filePath);
  const updated = updateManifestEntry(manifestText, basename(filePath), digest);
  writeFileSync(manifestPath, updated, 'utf8');
  return digest;
}

export async function verifyManifestAgainstFiles(manifestPath, filePaths) {
  const manifestText = readFileSync(manifestPath, 'utf8');
  for (const filePath of filePaths) {
    const digest = await hashFile(filePath);
    verifyManifestEntry(manifestText, basename(filePath), digest);
  }
}

async function main(argv) {
  const [command, manifestPath, ...filePaths] = argv;
  if (!command || !manifestPath || filePaths.length === 0) {
    throw new Error(
      'usage: tools/release-manifest.mjs <update|verify> <manifest-path> <file-path>...',
    );
  }

  if (command === 'update') {
    if (filePaths.length !== 1) {
      throw new Error('update expects exactly one artefact file path.');
    }
    await updateManifestFromFile(manifestPath, filePaths[0]);
    return;
  }

  if (command === 'verify') {
    await verifyManifestAgainstFiles(manifestPath, filePaths);
    return;
  }

  throw new Error(`Unknown command "${command}". Expected "update" or "verify".`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
