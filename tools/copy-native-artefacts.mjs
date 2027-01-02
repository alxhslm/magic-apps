#!/usr/bin/env node
/**
 * Copies the expensive native build artefacts from the source checkout into this worktree.
 *
 * A fresh worktree cannot launch either app until the N-API addon, the Swift dylib and the
 * String Catalog exist, and building them cold is the slow part of setting one up. The same
 * files are already built in the source checkout on this machine, so they are copied instead.
 *
 * Only artefacts that depend on nothing in this worktree are copied. The `.appex` extensions
 * and the JS bundles are rebuilt: they are cheap, and a stale one would make a bundle look
 * like it has a change it does not have.
 *
 * Run by `paseo.json`'s `worktree.setup`. Prints what it did, and why it skipped what it
 * skipped, so a worktree that will not launch says which artefact is missing rather than
 * failing an unhandled `Not found` from the addon loader.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const APPS = ['magimail', 'magical'];

/** The artefacts to copy, per app. Paths are relative to the app directory. */
const ARTEFACTS = [
  'native/addon/build/Release', // the N-API addon: node-gyp, the slowest
  'native/addon/.build/release', // lib<App>Native.dylib
  'native/ui/build/Compiled', // the String Catalog the SwiftUI views read
];

/** Source checkouts that are not worth copying from, newest-first by their own mtime. */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/**
 * Where the artefacts come from.
 *
 * `PASEO_SOURCE_CHECKOUT_PATH` is paseo's own answer and is used when it is set. It is the
 * main checkout, which is not always the one a person worked in most recently.
 */
function sourceRoot() {
  const fromPaseo = process.env.PASEO_SOURCE_CHECKOUT_PATH;
  if (fromPaseo && fs.existsSync(fromPaseo)) return fromPaseo;
  // Fallback for running this by hand: the parent of a linked worktree's gitdir is one level
  // up from `.git/worktrees/<name>`, but the common dir's parent is the source checkout.
  try {
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], process.cwd());
    return path.dirname(common.trim());
  } catch {
    return null;
  }
}

function commitOf(root) {
  try {
    return git(['rev-parse', 'HEAD'], root).trim();
  } catch {
    return null;
  }
}

/**
 * Whether artefacts built in `root` can be trusted in this worktree.
 *
 * The dylib and addon are compiled from Swift and C++ sources, so they are only current for the
 * commit they were built at. Anything that touched those sources, or that cannot be shown to be
 * identical, is built from scratch: a stale native binary links against headers this worktree
 * does not have, and the symptom is a crash rather than a build error.
 */
function isTrustworthy(source, worktree) {
  const head = commitOf(worktree);
  if (!head) return { ok: false, why: 'this worktree has no commit' };

  const sourceHead = commitOf(source);
  if (!sourceHead) return { ok: false, why: 'the source checkout has no commit' };

  // Native sources are what the copied binaries were built from.
  try {
    const diff = git(
      ['diff', '--name-only', sourceHead, head, '--', '*/native/*'],
      worktree,
    ).trim();
    if (diff) {
      return {
        ok: false,
        why: `the native sources differ from the source checkout's commit:\n${diff}`,
      };
    }
  } catch {
    return { ok: false, why: `cannot compare ${sourceHead} with ${head}` };
  }

  return {
    ok: true,
    why: `native sources identical between ${sourceHead.slice(0, 8)} and ${head.slice(0, 8)}`,
  };
}

function countFiles(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true }).length;
  } catch {
    return 0;
  }
}

function main() {
  const worktree = process.cwd();
  const source = sourceRoot();
  if (!source) {
    console.log('[native-artefacts] no source checkout found; build them with `pnpm run magimail`');
    return;
  }
  if (path.resolve(source) === path.resolve(worktree)) {
    console.log('[native-artefacts] running in the source checkout; nothing to copy');
    return;
  }

  const trust = isTrustworthy(source, worktree);
  if (!trust.ok) {
    console.log(`[native-artefacts] not copying: ${trust.why}`);
    console.log(
      '[native-artefacts] first launch will need a full build (see docs/developer-guidelines/debugging.md)',
    );
    return;
  }
  console.log(`[native-artefacts] ${trust.why}`);

  for (const app of APPS) {
    for (const rel of ARTEFACTS) {
      const from = path.join(source, 'apps', app, rel);
      const to = path.join(worktree, 'apps', app, rel);
      if (!fs.existsSync(from)) {
        console.log(`[native-artefacts] ${app}/${rel}: absent in the source, left to the build`);
        continue;
      }
      fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
      console.log(`[native-artefacts] ${app}/${rel}: ${countFiles(to)} files`);
    }
  }
}

main();
