import { describe, it, expect } from 'vitest';
import { isThreadReference, isThreadUrl } from '../src/thread-url.js';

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

describe('isThreadReference', () => {
  it('accepts a whole permalink reference and nothing longer', () => {
    expect(isThreadReference('thread-f:1876779786492597973')).toBe(true);
    expect(isThreadReference('thread-a:1876779786492597973')).toBe(true);
    expect(isThreadReference('inbox/thread-f:1876779786492597973')).toBe(false);
    expect(isThreadReference('18fa24b91ac051')).toBe(false);
    expect(isThreadReference('thread-f:1876779786492597973|msg-f:1876779786492597973')).toBe(false);
  });
});
