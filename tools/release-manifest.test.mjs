import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hashFile,
  updateManifestEntry,
  updateManifestFromFile,
  verifyManifestAgainstFiles,
  verifyManifestEntry,
} from './release-manifest.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'magic-release-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

const SAMPLE_MANIFEST = `version: 0.7.0
files:
  - url: Magical-0.7.0-arm64-mac.zip
    sha512: zipHashBefore==
    size: 1000
  - url: Magical-0.7.0-arm64.dmg
    sha512: dmgHashBefore==
    size: 2000
    blockMapSize: 12345
path: Magical-0.7.0-arm64-mac.zip
sha512: zipHashBefore==
releaseDate: '2026-11-30T10:00:00.000Z'
`;

describe('release-manifest', () => {
  it('updates only the named DMG entry while preserving other entries and metadata', () => {
    const updated = updateManifestEntry(SAMPLE_MANIFEST, 'Magical-0.7.0-arm64.dmg', {
      sha512: 'stapledDmgHash==',
      size: 2080,
    });

    expect(updated).toContain(
      '  - url: Magical-0.7.0-arm64-mac.zip\n    sha512: zipHashBefore==\n    size: 1000',
    );
    expect(updated).toContain(
      '  - url: Magical-0.7.0-arm64.dmg\n    sha512: stapledDmgHash==\n    size: 2080\n    blockMapSize: 12345',
    );
    expect(updated).toContain('path: Magical-0.7.0-arm64-mac.zip\nsha512: zipHashBefore==');
  });

  it('rejects a manifest whose size or sha512 disagrees with the file on disk', () => {
    expect(() =>
      verifyManifestEntry(SAMPLE_MANIFEST, 'Magical-0.7.0-arm64.dmg', {
        sha512: 'dmgHashBefore==',
        size: 2080,
      }),
    ).toThrow(/size mismatch/i);

    expect(() =>
      verifyManifestEntry(SAMPLE_MANIFEST, 'Magical-0.7.0-arm64.dmg', {
        sha512: 'differentHash==',
        size: 2000,
      }),
    ).toThrow(/sha512 mismatch/i);
  });

  it('updates and verifies real files on disk', async () => {
    const dir = makeTempDir();
    const dmgPath = join(dir, 'Magical-0.7.0-arm64.dmg');
    const zipPath = join(dir, 'Magical-0.7.0-arm64-mac.zip');
    const manifestPath = join(dir, 'latest-mac.yml');

    writeFileSync(zipPath, 'zip-payload');
    writeFileSync(dmgPath, 'dmg-payload-unstapled');

    const zipDigest = await hashFile(zipPath);
    const dmgBefore = await hashFile(dmgPath);
    writeFileSync(
      manifestPath,
      [
        'version: 0.7.0',
        'files:',
        '  - url: Magical-0.7.0-arm64-mac.zip',
        `    sha512: ${zipDigest.sha512}`,
        `    size: ${zipDigest.size}`,
        '  - url: Magical-0.7.0-arm64.dmg',
        `    sha512: ${dmgBefore.sha512}`,
        `    size: ${dmgBefore.size}`,
        '    blockMapSize: 512',
        'path: Magical-0.7.0-arm64-mac.zip',
        `sha512: ${zipDigest.sha512}`,
        "releaseDate: '2026-11-30T10:00:00.000Z'",
        '',
      ].join('\n'),
    );

    // Simulate stapling changing the DMG bytes.
    writeFileSync(dmgPath, 'dmg-payload-unstapled+notary-ticket');
    expect(() => verifyManifestAgainstFiles(manifestPath, [dmgPath, zipPath])).toThrow(
      /size mismatch/i,
    );

    updateManifestFromFile(manifestPath, dmgPath);
    expect(() => verifyManifestAgainstFiles(manifestPath, [dmgPath, zipPath])).not.toThrow();
  });
});

describe('tools/release.sh', () => {
  function setupReleaseSandbox() {
    const dir = makeTempDir();
    const binDir = join(dir, 'bin');
    const releaseDir = join(dir, 'release');
    execFileSync('mkdir', ['-p', binDir, releaseDir]);

    const dmgPath = join(releaseDir, 'Magical-0.7.0-arm64.dmg');
    const zipPath = join(releaseDir, 'Magical-0.7.0-arm64-mac.zip');
    const manifestPath = join(releaseDir, 'latest-mac.yml');
    writeFileSync(zipPath, 'zip-bytes');
    writeFileSync(dmgPath, 'dmg-bytes-before-staple');
    // Older release artefacts that must not be uploaded.
    writeFileSync(join(releaseDir, 'Magical-0.6.0-arm64.dmg'), 'old-dmg');
    writeFileSync(join(releaseDir, 'Magical-0.6.0-arm64-mac.zip'), 'old-zip');
    writeFileSync(join(releaseDir, 'Magical-0.6.0-arm64.dmg.blockmap'), 'old-blockmap');

    return { dir, binDir, releaseDir, dmgPath, zipPath, manifestPath };
  }

  async function writeConsistentManifest(manifestPath, dmgPath, zipPath) {
    const dmgDigest = await hashFile(dmgPath);
    const zipDigest = await hashFile(zipPath);
    writeFileSync(
      manifestPath,
      [
        'version: 0.7.0',
        'files:',
        '  - url: Magical-0.7.0-arm64-mac.zip',
        `    sha512: ${zipDigest.sha512}`,
        `    size: ${zipDigest.size}`,
        '  - url: Magical-0.7.0-arm64.dmg',
        `    sha512: ${dmgDigest.sha512}`,
        `    size: ${dmgDigest.size}`,
        '    blockMapSize: 123',
        'path: Magical-0.7.0-arm64-mac.zip',
        `sha512: ${zipDigest.sha512}`,
        "releaseDate: '2026-11-30T10:00:00.000Z'",
        '',
      ].join('\n'),
    );
  }

  it('release_upload filters binaries on TARGET_VERSION and uploads latest-mac.yml last', async () => {
    const { dir, binDir, releaseDir, dmgPath, zipPath, manifestPath } = setupReleaseSandbox();
    await writeConsistentManifest(manifestPath, dmgPath, zipPath);

    const awsLog = join(dir, 'aws.log');
    const fakeAws = join(binDir, 'aws');
    writeFileSync(fakeAws, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${awsLog}"\n`);
    chmodSync(fakeAws, 0o755);

    execFileSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        export PATH="${binDir}:$PATH"
        REPO_ROOT="${REPO_ROOT}"
        RELEASE_APP_ID=magical
        RELEASE_APP_NAME=Magical
        RELEASE_ENV_PREFIX=MAGICAL
        . "$REPO_ROOT/tools/release.sh"
        RELEASE_DIR="${releaseDir}"
        TARGET_VERSION=0.7.0
        R2_BUCKET=test-bucket
        BUCKET_PREFIX=magical
        R2_ACCOUNT_ID=acct
        R2_ACCESS_KEY_ID=key
        R2_SECRET_ACCESS_KEY=secret
        SKIP_UPLOAD=0
        AWS_CMD=(aws --endpoint-url "https://acct.r2.cloudflarestorage.com" --region auto)
        DMG_FILE="${dmgPath}"
        ZIP_FILE="${zipPath}"
        MANIFEST_FILE="${manifestPath}"
        release_upload
        `,
      ],
      { encoding: 'utf8' },
    );

    const calls = readFileSync(awsLog, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain('--include Magical-0.7.0-*.dmg');
    expect(calls[0]).toContain('--include Magical-0.7.0-*.zip');
    expect(calls[0]).toContain('--include Magical-0.7.0-*.blockmap');
    expect(calls[0]).not.toContain('--include *.dmg');
    expect(calls[1]).toContain(`${manifestPath} s3://test-bucket/magical/latest-mac.yml`);
    expect(calls[2]).toContain('Magical-0.7.0-arm64.dmg s3://test-bucket/magical/Magical.dmg');
  });

  it('release_notarise regenerates latest-mac.yml from the stapled DMG', async () => {
    const { binDir, dmgPath, zipPath, manifestPath } = setupReleaseSandbox();
    await writeConsistentManifest(manifestPath, dmgPath, zipPath);

    const fakeXcrun = join(binDir, 'xcrun');
    writeFileSync(
      fakeXcrun,
      `#!/usr/bin/env bash
if [ "$1" = "notarytool" ]; then
  exit 0
fi
if [ "$1" = "stapler" ] && [ "$2" = "staple" ]; then
  printf '+stapled-ticket' >> "$3"
  exit 0
fi
exit 1
`,
    );
    chmodSync(fakeXcrun, 0o755);

    execFileSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        export PATH="${binDir}:$PATH"
        REPO_ROOT="${REPO_ROOT}"
        RELEASE_APP_ID=magical
        RELEASE_APP_NAME=Magical
        RELEASE_ENV_PREFIX=MAGICAL
        . "$REPO_ROOT/tools/release.sh"
        SKIP_NOTARIZE=0
        DMG_FILE="${dmgPath}"
        ZIP_FILE="${zipPath}"
        MANIFEST_FILE="${manifestPath}"
        release_notarise
        `,
      ],
      { encoding: 'utf8' },
    );

    expect(() => verifyManifestAgainstFiles(manifestPath, [dmgPath, zipPath])).not.toThrow();
  });

  it('release_notarise with SKIP_NOTARIZE=1 keeps the unstapled DMG manifest consistent', async () => {
    const { dmgPath, zipPath, manifestPath } = setupReleaseSandbox();
    await writeConsistentManifest(manifestPath, dmgPath, zipPath);

    execFileSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        REPO_ROOT="${REPO_ROOT}"
        RELEASE_APP_ID=magical
        RELEASE_APP_NAME=Magical
        RELEASE_ENV_PREFIX=MAGICAL
        . "$REPO_ROOT/tools/release.sh"
        SKIP_NOTARIZE=1
        DMG_FILE="${dmgPath}"
        ZIP_FILE="${zipPath}"
        MANIFEST_FILE="${manifestPath}"
        release_notarise
        `,
      ],
      { encoding: 'utf8' },
    );

    expect(() => verifyManifestAgainstFiles(manifestPath, [dmgPath, zipPath])).not.toThrow();
  });

  it('release_build fails when latest-mac.yml disagrees with the DMG on disk', async () => {
    const { releaseDir, dmgPath, zipPath, manifestPath } = setupReleaseSandbox();
    await writeConsistentManifest(manifestPath, dmgPath, zipPath);
    // Corrupt/modify the DMG after manifest generation.
    writeFileSync(dmgPath, 'different-dmg-bytes');

    expect(() =>
      execFileSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `
          REPO_ROOT="${REPO_ROOT}"
          RELEASE_APP_ID=magical
          RELEASE_APP_NAME=Magical
          RELEASE_ENV_PREFIX=MAGICAL
          . "$REPO_ROOT/tools/release.sh"
          APP_DIR="$(mktemp -d)"
          mkdir -p "$APP_DIR/scripts"
          cat > "$APP_DIR/scripts/build-app.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
          chmod +x "$APP_DIR/scripts/build-app.sh"
          RELEASE_DIR="${releaseDir}"
          TARGET_VERSION=0.7.0
          SKIP_BUILD=0
          release_build
          `,
        ],
        { encoding: 'utf8', stdio: 'pipe' },
      ),
    ).toThrow();
  });

  function setupTempGitRepo() {
    const root = makeTempDir();
    const remote = join(root, 'remote.git');
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '--bare', remote]);
    execFileSync('git', ['init', '-b', 'main', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@work.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test User']);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);

    execFileSync('mkdir', ['-p', join(repo, 'apps/magical/scripts'), join(repo, 'tools')]);
    writeFileSync(
      join(repo, 'apps/magical/electron-builder.json'),
      JSON.stringify({
        publish: { provider: 'generic', url: 'https://updates.macmagic.app/magical/' },
      }),
    );
    execFileSync('cp', [join(REPO_ROOT, 'tools/release.sh'), join(repo, 'tools/release.sh')]);
    execFileSync('cp', [
      join(REPO_ROOT, 'tools/release-manifest.mjs'),
      join(repo, 'tools/release-manifest.mjs'),
    ]);
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(repo, 'node_modules')]);

    writeFileSync(
      join(repo, 'apps/magical/scripts/build-app.sh'),
      `#!/usr/bin/env bash
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$APP_DIR/release"
printf 'zip-content' > "$APP_DIR/release/Magical-\${MAGIC_BUILD_VERSION}-arm64-mac.zip"
printf 'dmg-content' > "$APP_DIR/release/Magical-\${MAGIC_BUILD_VERSION}-arm64.dmg"
node -e '
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const rel = process.argv[1];
const ver = process.argv[2];
const zip = "Magical-" + ver + "-arm64-mac.zip";
const dmg = "Magical-" + ver + "-arm64.dmg";
const statHash = (f) => {
  const b = fs.readFileSync(path.join(rel, f));
  return { size: b.length, sha512: crypto.createHash("sha512").update(b).digest("base64") };
};
const z = statHash(zip);
const d = statHash(dmg);
fs.writeFileSync(path.join(rel, "latest-mac.yml"), [
  "version: " + ver,
  "files:",
  "  - url: " + zip,
  "    sha512: " + z.sha512,
  "    size: " + z.size,
  "  - url: " + dmg,
  "    sha512: " + d.sha512,
  "    size: " + d.size,
  "path: " + zip,
  "sha512: " + z.sha512,
  "releaseDate: 2026-11-30T10:00:00.000Z",
  ""
].join("\\n"));
' "$APP_DIR/release" "$MAGIC_BUILD_VERSION"
`,
    );
    chmodSync(join(repo, 'apps/magical/scripts/build-app.sh'), 0o755);

    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'chore: initial']);
    execFileSync('git', ['-C', repo, 'tag', '-a', 'magical-v0.6.0', '-m', 'Release Magical 0.6.0']);
    execFileSync('git', ['-C', repo, 'push', '-u', 'origin', 'main', '--tags']);

    return repo;
  }

  function commitFile(repo, relPath, message) {
    const file = join(repo, relPath);
    execFileSync('mkdir', ['-p', dirname(file)]);
    writeFileSync(file, `${message}\n`);
    execFileSync('git', ['-C', repo, 'add', relPath]);
    execFileSync('git', ['-C', repo, 'commit', '-m', message]);
    execFileSync('git', ['-C', repo, 'push', 'origin', 'main']);
  }

  // release.sh switches to CI mode under GitHub Actions, which changes the git
  // checks these tests exercise. Strip the runner's variables so the tests see
  // the local behaviour on every machine.
  function releaseEnv() {
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS;
    delete env.GITHUB_REF_TYPE;
    delete env.GITHUB_REF_NAME;
    return env;
  }

  function magicalCommand(repo, args) {
    return [
      '-euo',
      'pipefail',
      '-c',
      `
      REPO_ROOT="${repo}"
      RELEASE_APP_ID=magical
      RELEASE_APP_NAME=Magical
      RELEASE_ENV_PREFIX=MAGICAL
      . "$REPO_ROOT/tools/release.sh"
      release_main ${args}
      `,
    ];
  }

  function magicalDryRun(repo) {
    return magicalCommand(repo, '--dry-run');
  }

  it('derives the version only from commits touching the app or shared packages', () => {
    const repo = setupTempGitRepo();
    commitFile(repo, 'apps/magimail/src/change.ts', 'feat(magimail): only magimail changed');

    const otherAppOnly = spawnSync('bash', magicalDryRun(repo), {
      cwd: repo,
      encoding: 'utf8',
      env: releaseEnv(),
    });
    expect(otherAppOnly.status).not.toBe(0);
    expect(otherAppOnly.stderr).toContain(
      'No commits affecting Magical since magical-v0.6.0. Nothing to release.',
    );

    commitFile(repo, 'packages/core/src/change.ts', 'feat(core): shared change');
    const sharedOutput = execFileSync('bash', magicalDryRun(repo), {
      cwd: repo,
      encoding: 'utf8',
      env: releaseEnv(),
    });
    expect(sharedOutput).toContain('Target version: 0.7.0');
  });

  it('detects a BREAKING CHANGE footer in a commit body', () => {
    const repo = setupTempGitRepo();
    commitFile(
      repo,
      'apps/magical/src/api.ts',
      'feat: replace API\n\nBREAKING CHANGE: removes the old API',
    );

    const output = execFileSync('bash', magicalDryRun(repo), {
      cwd: repo,
      encoding: 'utf8',
      env: releaseEnv(),
    });
    expect(output).toContain('Target version: 1.0.0');
  });

  it('refuses to release when local main is ahead of origin/main', () => {
    const repo = setupTempGitRepo();
    commitFile(repo, 'apps/magical/src/change.ts', 'feat: next release');
    writeFileSync(join(repo, 'apps/magical/src/local.ts'), 'local only\n');
    execFileSync('git', ['-C', repo, 'add', 'apps/magical/src/local.ts']);
    execFileSync('git', ['-C', repo, 'commit', '-m', 'chore: local only']);

    const result = spawnSync(
      'bash',
      magicalCommand(
        repo,
        '--yes --skip-notarize --skip-upload --skip-github-release --skip-homebrew',
      ),
      { cwd: repo, encoding: 'utf8', env: releaseEnv() },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is not origin/main');
  });

  it('dry run and --skip-upload --skip-github-release --skip-homebrew --skip-notarize both pass', () => {
    const repo = setupTempGitRepo();
    commitFile(repo, 'apps/magical/src/change.ts', 'feat: next release');

    const dryOutput = execFileSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        REPO_ROOT="${repo}"
        RELEASE_APP_ID=magical
        RELEASE_APP_NAME=Magical
        RELEASE_ENV_PREFIX=MAGICAL
        . "$REPO_ROOT/tools/release.sh"
        release_main --dry-run
        `,
      ],
      { cwd: repo, encoding: 'utf8', env: releaseEnv() },
    );
    expect(dryOutput).toContain('Dry run checks passed.');

    const skipOutput = execFileSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
        REPO_ROOT="${repo}"
        RELEASE_APP_ID=magical
        RELEASE_APP_NAME=Magical
        RELEASE_ENV_PREFIX=MAGICAL
        . "$REPO_ROOT/tools/release.sh"
        release_main --yes --skip-notarize --skip-upload --skip-github-release --skip-homebrew
        `,
      ],
      { cwd: repo, encoding: 'utf8', env: releaseEnv() },
    );
    expect(skipOutput).toContain('Magical 0.7.0 released');
  });
});
