import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

/**
 * The Focus Filter state crosses three languages before it reaches the app, and
 * every boundary is a bare string:
 *
 *   MagimailAppIntents.appex  →  focus-filter.json  →  main.ts
 *
 * Nothing type-checks across those hops. Rename the Swift property without
 * touching the reader and the filter keeps registering, keeps appearing in
 * System Settings and keeps writing its file — it simply stops meaning
 * anything, because the far side reads a key that is no longer there and
 * silently falls back to `false`.
 *
 * The distributed notification is the same hazard on the other half: the
 * extension posts a bare name and nothing checks it against the name the app
 * watches, so a rename leaves both sides working and neither talking.
 *
 * The hand-written `Metadata.appintents` is the same hazard one layer up: it
 * names the intent's parameters independently of the Swift that implements
 * them, and an entry that does not match a real property is not an error
 * anywhere — it just never resolves. That is not hypothetical. A single
 * wrong character in this file (`0a11` for `0A11` in the mangled type name)
 * left the extension registered and healthy-looking while the Focus UI showed
 * nothing at all.
 *
 * These assertions are deliberately about agreement, not about any particular
 * spelling: rename the field freely, but rename it everywhere.
 */
const APP = path.resolve(__dirname, '../..');
const read = (rel: string) => readFileSync(path.join(APP, rel), 'utf8');

const INTENT = 'native/extensions/intents/Sources/main.swift';
const READER = 'src/main/owners/focus-filter/focus-filter-manager.ts';
const METADATA = 'native/extensions/intents/Resources/Metadata.appintents/extract.actionsdata';

/** The keys written into focus-filter.json by the extension's `perform()`. */
function payloadKeys(src: string): string[] {
  const marker = 'let payload: [String: Any] = [';
  const start = src.indexOf(marker);
  expect(start, 'the intent no longer builds a payload dictionary').toBeGreaterThan(-1);
  // Start after the type annotation, whose own brackets would end the slice early.
  const open = start + marker.length;
  const block = src.slice(open, src.indexOf('\n        ]', open));
  return [...block.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)":/g)].map((m) => m[1]);
}

describe('Focus Filter cross-language contract', () => {
  it('every key the extension writes is read by the app', () => {
    const written = payloadKeys(read(INTENT));
    const reader = read(READER);

    expect(written).toContain('activeAccountIds');
    expect(written).toContain('disableExcludedAccounts');

    for (const key of written) {
      // `timestamp` and `isFilterActive` are written for humans and for future
      // use; only the keys the reader consumes are part of the contract.
      if (key === 'timestamp' || key === 'isFilterActive') continue;
      expect(reader, `nothing reads "${key}" out of focus-filter.json`).toContain(`json?.${key}`);
    }
  });

  it('the app watches the notification the extension posts', () => {
    const intent = read(INTENT);
    const reader = read(READER);

    const posted = /NSNotification\.Name\("([^"]+)"\)/.exec(intent)?.[1];
    expect(posted, 'the intent no longer posts a distributed notification').toBeTruthy();
    expect(reader, `the extension posts  and nothing in the app watches it`).toContain(
      `'${posted}'`,
    );
  });

  it('the hand-written metadata names parameters the intent actually declares', () => {
    const intent = read(INTENT);
    const metadata = JSON.parse(read(METADATA));
    const declared = [...intent.matchAll(/public var ([A-Za-z_][A-Za-z0-9_]*):/g)].map((m) => m[1]);

    const named: string[] = Object.values<{ parameters?: { name: string }[] }>(metadata.actions)
      .flatMap((action) => action.parameters ?? [])
      .map((parameter) => parameter.name);

    expect(named.length).toBeGreaterThan(0);
    for (const name of named) {
      expect(
        declared,
        `Metadata.appintents names "${name}", which the intent does not declare`,
      ).toContain(name);
    }
  });

  it('the metadata points at the intent and entity types the extension defines', () => {
    const intent = read(INTENT);
    const metadata = JSON.parse(read(METADATA));

    const types = [
      ...Object.values<{ fullyQualifiedTypeName?: string }>(metadata.actions),
      ...Object.values<{ fullyQualifiedTypeName?: string }>(metadata.entities ?? {}),
      ...Object.values<{ fullyQualifiedTypeName?: string }>(metadata.queries ?? {}),
    ]
      .map((entry) => entry.fullyQualifiedTypeName)
      .filter((name): name is string => Boolean(name));

    expect(types.length).toBeGreaterThan(0);
    for (const qualified of types) {
      const bare = qualified.split('.').pop()!;
      expect(
        intent,
        `metadata references ${qualified}, which the extension does not define`,
      ).toMatch(new RegExp(`(struct|enum|final class)\\s+${bare}\\b`));
    }
  });

  it('mangled type names use the module the extension is actually built as', () => {
    const buildScript = read('native/extensions/intents/build.sh');
    const metadata = JSON.parse(read(METADATA));
    const moduleName = /PRODUCT_NAME="([^"]+)"/.exec(buildScript)?.[1];

    expect(moduleName, 'cannot determine the module name from build.sh').toBeTruthy();

    const mangled = Object.values<{ mangledTypeName?: string }>(metadata.actions)
      .map((action) => action.mangledTypeName)
      .filter((name): name is string => Boolean(name));

    expect(mangled.length).toBeGreaterThan(0);
    for (const name of mangled) {
      // Swift mangles a module as <length><name>, so the module the metadata
      // claims must be the one `swiftc` is told to produce.
      expect(name).toContain(`${moduleName!.length}${moduleName}`);
    }
  });
  it('vends a Focus Filter with no notification predicate', () => {
    const intent = read(INTENT);
    const start = intent.indexOf('var appContext: FocusFilterAppContext');
    expect(start, 'the intent no longer declares appContext').toBeGreaterThan(-1);
    const body = intent.slice(start, intent.indexOf('public init()', start));

    expect(body, 'appContext must return an empty context').toContain('FocusFilterAppContext()');
    expect(body).not.toContain('notificationFilterPredicate');
    expect(body).not.toContain('NSPredicate');
  });

  // With no notification predicate, the check in this app is the only thing that keeps a
  // Focus-muted account quiet, so it has to run before any banner is built or posted.
  // See `docs/magimail/focus-filters.md`.
  it('silences a Focus-muted account before posting', () => {
    const manager = read('src/main/surfaces/notification-manager.ts');

    const guard = manager.indexOf('isAccountMutedByFocus(accountId)');
    const post = manager.indexOf('postNotification({');
    expect(guard, 'the Focus filter is not checked before posting').toBeGreaterThan(-1);
    expect(post).toBeGreaterThan(guard);
  });
});
