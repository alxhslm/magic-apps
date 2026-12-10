import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  readFocusFilterFile,
  watchFocusFilterNotification,
  type FocusNotificationSource,
} from '../src/focus-filter-file.js';

/**
 * The Focus filter is written by a sandboxed extension and read by the app, and
 * nothing type-checks across that hop. These cover the reader's own rules: which
 * candidate wins, and what an unreadable file means.
 */

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-filter-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, contents: string): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  return file;
};

describe('readFocusFilterFile', () => {
  it('reads the first candidate that exists', () => {
    const group = write('group.json', JSON.stringify({ activeAccountIds: ['from_group'] }));
    const legacy = write('legacy.json', JSON.stringify({ activeAccountIds: ['from_legacy'] }));

    expect(readFocusFilterFile([group, legacy])).toEqual({ activeAccountIds: ['from_group'] });
  });

  it('falls through a null candidate rather than treating it as an error', () => {
    // What an unsigned build gives: no App Group, so no container path.
    const legacy = write('legacy.json', JSON.stringify({ activeAccountIds: ['from_legacy'] }));

    expect(readFocusFilterFile([null, legacy])).toEqual({ activeAccountIds: ['from_legacy'] });
  });

  it('falls through a candidate that does not exist', () => {
    const legacy = write('legacy.json', JSON.stringify({ activeAccountIds: ['from_legacy'] }));

    expect(readFocusFilterFile([path.join(dir, 'missing.json'), legacy])).toEqual({
      activeAccountIds: ['from_legacy'],
    });
  });

  it('is null when no candidate exists, which is no filter rather than an error', () => {
    expect(readFocusFilterFile([path.join(dir, 'missing.json'), null])).toBeNull();
  });

  it('is null for a file that will not parse, rather than keeping the last filter', () => {
    // Holding the previous filter would silence accounts with nothing left on disk to
    // explain why, and no Focus change coming to lift it.
    expect(readFocusFilterFile([write('broken.json', '{ not json')])).toBeNull();
  });

  it('is null for a JSON array, which is not the object the extension writes', () => {
    expect(readFocusFilterFile([write('array.json', '[]')])).toBeNull();
  });

  it('is null for JSON null', () => {
    expect(readFocusFilterFile([write('null.json', 'null')])).toBeNull();
  });
});

describe('watchFocusFilterNotification', () => {
  /** Records what the reader asked the addon to do, and fires the notification on demand. */
  function fakeSource(): {
    source: FocusNotificationSource;
    calls: string[];
    fire: () => void;
  } {
    const calls: string[] = [];
    let notify: (() => void) | null = null;
    return {
      calls,
      fire: () => notify?.(),
      source: {
        setFocusCallback: (cb) => {
          calls.push('setFocusCallback');
          notify = cb;
        },
        focusWatch: (name) => calls.push(`focusWatch:${name}`),
      },
    };
  }

  it('registers the callback and then the name, and reports success', () => {
    const { source, calls } = fakeSource();

    expect(watchFocusFilterNotification(source, 'com.example.focusFilterChanged', () => {})).toBe(
      true,
    );
    expect(calls).toEqual(['setFocusCallback', 'focusWatch:com.example.focusFilterChanged']);
  });

  it('says so when the addon cannot observe, so a read-only launch is not silent', () => {
    // A build with no native addon: the filter is read once and never updates.
    expect(watchFocusFilterNotification({}, 'com.example.focusFilterChanged', () => {})).toBe(
      false,
    );
  });

  it('passes the notification straight through to the caller, with no payload', () => {
    const { source, fire } = fakeSource();
    let fired = 0;

    watchFocusFilterNotification(source, 'com.example.focusFilterChanged', () => {
      fired += 1;
    });
    fire();

    expect(fired).toBe(1);
  });
});
