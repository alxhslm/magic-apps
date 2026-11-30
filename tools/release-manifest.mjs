#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

/**
 * Compute byte size and base64-encoded SHA-512 digest for a release artefact,
 * matching the format electron-builder writes to latest-mac.yml.
 */
export function hashFile(filePath) {
  const bytes = readFileSync(filePath);
  return {
    size: bytes.length,
    sha512: createHash('sha512').update(bytes).digest('base64'),
  };
}

function loadEntry(manifestText, fileName) {
  const manifest = parse(manifestText);
  const item = manifest?.files?.find((entry) => entry?.url === fileName);
  if (!item) {
    throw new Error(`Manifest does not contain a files entry for "${fileName}".`);
  }
  return { manifest, item };
}

/**
 * Update the sha512 and size of a named artefact entry in latest-mac.yml.
 */
export function updateManifestEntry(manifestText, fileName, { sha512, size }) {
  const { manifest, item } = loadEntry(manifestText, fileName);
  item.sha512 = sha512;
  item.size = size;
  if (manifest.path === fileName) {
    manifest.sha512 = sha512;
  }
  return stringify(manifest);
}

/**
 * Verify that the manifest entry for fileName matches the given sha512 and size.
 */
export function verifyManifestEntry(manifestText, fileName, { sha512, size }) {
  const { manifest, item } = loadEntry(manifestText, fileName);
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
  if (manifest.path === fileName && manifest.sha512 !== sha512) {
    throw new Error(
      `Manifest top-level sha512 mismatch for "${fileName}": manifest has ${manifest.sha512}, disk has ${sha512}.`,
    );
  }
}

export function updateManifestFromFile(manifestPath, filePath) {
  const digest = hashFile(filePath);
  const updated = updateManifestEntry(
    readFileSync(manifestPath, 'utf8'),
    basename(filePath),
    digest,
  );
  writeFileSync(manifestPath, updated, 'utf8');
  return digest;
}

export function verifyManifestAgainstFiles(manifestPath, filePaths) {
  const manifestText = readFileSync(manifestPath, 'utf8');
  for (const filePath of filePaths) {
    verifyManifestEntry(manifestText, basename(filePath), hashFile(filePath));
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const [command, manifestPath, ...filePaths] = process.argv.slice(2);
    if (!command || !manifestPath || filePaths.length === 0) {
      throw new Error(
        'usage: tools/release-manifest.mjs <update|verify> <manifest-path> <file-path>...',
      );
    }
    if (command === 'update') {
      if (filePaths.length !== 1) {
        throw new Error('update expects exactly one artefact file path.');
      }
      updateManifestFromFile(manifestPath, filePaths[0]);
    } else if (command === 'verify') {
      verifyManifestAgainstFiles(manifestPath, filePaths);
    } else {
      throw new Error(`Unknown command "${command}". Expected "update" or "verify".`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
