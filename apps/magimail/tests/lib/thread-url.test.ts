import { describe, it, expect } from 'vitest';
import {
  extractThreadIdFromUrl,
  isThreadReference,
  isThreadUrl,
} from '../../src/lib/thread-url.js';

const BASE = 'https://mail.google.com/mail/u/0/';

describe('isThreadUrl', () => {
  it('sees all three thread id forms under a mailbox name', () => {
    // Gmail writes a thread's id as its permalink reference, its legacy hex id, or an
    // opaque id, and which one it writes depends on where the thread was opened from.
    expect(isThreadUrl(`${BASE}#inbox/thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}#inbox/18fa24b91ac051`)).toBe(true);
    expect(isThreadUrl(`${BASE}#inbox/FMfcgzGxT123456789`)).toBe(true);
  });

  it('accepts the reference under any mailbox, not only the inbox', () => {
    expect(isThreadUrl(`${BASE}#all/thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}#sent/thread-a:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}#trash/thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}#category~updates/thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}#label/Trips/thread-f:1876779786492597973`)).toBe(true);
  });

  it('accepts a bare permalink reference as the whole hash', () => {
    expect(isThreadUrl(`${BASE}#thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}#thread-a:1876779786492597973`)).toBe(true);
  });

  it('accepts the query forms a print or popout view arrives with', () => {
    expect(isThreadUrl(`${BASE}?th=18fa24b91ac051`)).toBe(true);
    expect(isThreadUrl(`${BASE}?permthid=thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}?view=pt&permthid=thread-f:1876779786492597973`)).toBe(true);
    expect(isThreadUrl(`${BASE}?view=cv&th=18fa24b91ac051`)).toBe(true);
  });

  it('rejects lists, pages of lists and views that name no thread', () => {
    expect(isThreadUrl(`${BASE}#inbox`)).toBe(false);
    expect(isThreadUrl(`${BASE}#starred`)).toBe(false);
    expect(isThreadUrl(`${BASE}#label/work`)).toBe(false);
    expect(isThreadUrl(`${BASE}#category/social`)).toBe(false);
    expect(isThreadUrl(`${BASE}#inbox/p2`)).toBe(false);
    expect(isThreadUrl(`${BASE}#category/social/p2`)).toBe(false);
    expect(isThreadUrl(`${BASE}#label/Trips/p2`)).toBe(false);
    expect(isThreadUrl(`${BASE}#search/holiday/`)).toBe(false);
    expect(isThreadUrl(`${BASE}#settings/general`)).toBe(false);
    expect(isThreadUrl('not a url')).toBe(false);
    expect(isThreadUrl('')).toBe(false);
  });

  it('reads a thread under a label or search only from the last segment', () => {
    expect(isThreadUrl(`${BASE}#search/holiday/FMfcgzGxT123456789`)).toBe(true);
    expect(isThreadUrl(`${BASE}#label/Work%2FProjects/18fa24b91ac051`)).toBe(true);
    expect(isThreadUrl(`${BASE}#search/holiday`)).toBe(false);
  });

  it('ignores a trailing query on the hash, which a docked compose adds', () => {
    expect(isThreadUrl(`${BASE}#inbox/thread-f:1876779786492597973?compose=new`)).toBe(true);
  });
});

describe('extractThreadIdFromUrl', () => {
  it('returns the reference whole, from the hash or from a mailbox route', () => {
    expect(extractThreadIdFromUrl(`${BASE}#thread-f:1876779786492597973`)).toBe(
      'thread-f:1876779786492597973',
    );
    expect(extractThreadIdFromUrl(`${BASE}#inbox/thread-f:1876779786492597973`)).toBe(
      'thread-f:1876779786492597973',
    );
    expect(extractThreadIdFromUrl(`${BASE}#label/Trips/thread-f:1876779786492597973`)).toBe(
      'thread-f:1876779786492597973',
    );
  });

  it('reads the id out of a hex or opaque route', () => {
    expect(extractThreadIdFromUrl(`${BASE}#all/18fa24b91ac051`)).toBe('18fa24b91ac051');
    expect(extractThreadIdFromUrl(`${BASE}#inbox/FMfcgzGxT123456789`)).toBe('FMfcgzGxT123456789');
  });

  it('prefers the query parameter a print or popout view carries', () => {
    expect(extractThreadIdFromUrl(`${BASE}?th=18fa24b91ac051`)).toBe('18fa24b91ac051');
    expect(extractThreadIdFromUrl(`${BASE}?permthid=thread-f:1800000000000000`)).toBe(
      'thread-f:1800000000000000',
    );
  });

  it('accepts a decimal under a search route, which is how a calendar source link arrives', () => {
    // A resolved calendar source can land on `#search/<query>/<decimal>`. The id is all
    // digits, so it reads as hex as well, and the last segment is the id either way.
    const search = `${BASE}#search/meeting/1876779786492597973`;
    expect(isThreadUrl(search)).toBe(true);
    expect(extractThreadIdFromUrl(search)).toBe('1876779786492597973');
  });

  it('agrees with the gate about the hashes that carry a thread', () => {
    // Routes both functions know. A thread route yields the id the gate approved.
    for (const hash of ['#inbox/thread-f:187', '#all/18fa24b91ac051', '#inbox/FMfcgzGxT123']) {
      expect(isThreadUrl(`${BASE}${hash}`)).toBe(true);
      expect(extractThreadIdFromUrl(`${BASE}${hash}`)).not.toBeNull();
    }
    for (const hash of ['#inbox', '#inbox/p2', '#label/work']) {
      expect(isThreadUrl(`${BASE}${hash}`)).toBe(false);
      expect(extractThreadIdFromUrl(`${BASE}${hash}`)).toBeNull();
    }

    // The gate accepts a print or popout view with no id in it, and there is then nothing to
    // read. The two are different questions, so a caller that needs the id has to cope with
    // null on a route the gate passed.
    expect(isThreadUrl(`${BASE}?view=pt`)).toBe(true);
    expect(extractThreadIdFromUrl(`${BASE}?view=pt`)).toBeNull();
  });

  it('returns null where there is no thread to name', () => {
    expect(extractThreadIdFromUrl(`${BASE}#inbox`)).toBeNull();
    expect(extractThreadIdFromUrl(`${BASE}#inbox/p2`)).toBeNull();
    expect(extractThreadIdFromUrl(`${BASE}#label/work`)).toBeNull();
    expect(extractThreadIdFromUrl('not a url')).toBeNull();
    expect(extractThreadIdFromUrl('')).toBeNull();
  });
});

describe('isThreadReference', () => {
  it('accepts a whole permalink reference and nothing longer', () => {
    expect(isThreadReference('thread-f:1876779786492597973')).toBe(true);
    expect(isThreadReference('thread-a:1876779786492597973')).toBe(true);
    expect(isThreadReference('inbox/thread-f:1876779786492597973')).toBe(false);
    expect(isThreadReference('18fa24b91ac051')).toBe(false);
    expect(isThreadReference('thread-f:1876779786492597973|msg-f:1876779786492597973')).toBe(false);
  });
});
