import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAGICAL_ENTRY_PATHS, loadMagicalEntry } from './run.mjs';
import { CALENDAR_DECODER_DIST } from './checks/calendar-sync.mjs';
import { ATOM_POLLER_DIST } from './checks/gmail-atom.mjs';
import { MAGIMAIL_CSS_DIST } from './checks/magimail-css.mjs';
import { MAGICAL_CSS_DIST } from './checks/magical-css.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The source entries a tsup config builds. */
function tsupEntries(app) {
  const text = fs.readFileSync(path.join(ROOT, `apps/${app}/tsup.config.ts`), 'utf8');
  const match = text.match(/entry:\s*\[([\s\S]*?)\]/);
  expect(match, `${app}'s tsup config declares an entry array`).not.toBeNull();
  return [...match[1].matchAll(/'([^']+\.ts)'/g)].map((entry) => entry[1]);
}

/** The `src/` path tsup builds a dist path from, since it mirrors the source tree. */
function sourceFor(distRelative) {
  return `src/${distRelative.replace(/\.js$/, '.ts')}`;
}

describe('canary build paths', () => {
  const magicalEntries = tsupEntries('magical');
  const magimailEntries = tsupEntries('magimail');

  it('maps every Magical entry to the path tsup builds it to', () => {
    expect(Object.keys(MAGICAL_ENTRY_PATHS).sort()).toEqual([
      'calendar-poller',
      'calendar-recurrence',
      'event-links',
      'tasks-poller',
    ]);
    for (const relative of Object.values(MAGICAL_ENTRY_PATHS)) {
      expect(magicalEntries, `tsup should build ${relative}`).toContain(sourceFor(relative));
    }
  });

  it('matches every canary loader to a tsup entry', () => {
    for (const relative of [CALENDAR_DECODER_DIST, MAGICAL_CSS_DIST]) {
      expect(magicalEntries, `tsup should build ${relative}`).toContain(sourceFor(relative));
    }
    for (const relative of [ATOM_POLLER_DIST, MAGIMAIL_CSS_DIST]) {
      expect(magimailEntries, `tsup should build ${relative}`).toContain(sourceFor(relative));
    }
  });

  it('refuses an entry the map does not name', () => {
    expect(() => loadMagicalEntry('not-an-entry')).toThrow(/Unknown Magical entry/);
  });
});
