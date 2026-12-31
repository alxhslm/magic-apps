import { describe, it, expect, vi } from 'vitest';
import {
  buildThreadListPayload,
  parseThreadListSnapshot,
  readSyncThreadList,
} from '../../../../../src/main/owners/mailbox/inbox/sync-thread-list.js';
import { setGmailSyncStateForTest } from '../../../../../src/main/owners/mailbox/gmail-sync-state.js';

const PARTITION = 'persist:magimail_personal';

interface Entry {
  ref?: string;
  atomId?: string;
  email?: string;
  name?: string;
  ts?: number;
  subject?: string;
  snippet?: string;
  labels?: string[];
}

/** One message entry in the shape the thread-list query answers with. */
function messageEntry(entry: Entry): unknown[] {
  const out: unknown[] = new Array(72).fill(null);
  out[0] = entry.ref ?? 'msg-f:1873497444986126337';
  out[1] = [1, entry.email ?? 'sender@example.com', entry.name ?? 'Sender'];
  out[6] = entry.ts ?? 1_700_000_000_000;
  out[7] = entry.subject ?? 'A subject';
  out[9] = entry.snippet ?? 'A snippet';
  out[10] = entry.labels ?? ['^all', '^i', '^u'];
  out[55] = entry.atomId ?? '1a00000000000001';
  out[71] = [1];
  return out;
}

function threadNode(threadRef: string, entries: unknown[][]): unknown[] {
  return [
    threadRef,
    null,
    [null, null, null, null, null, null, [['Subject', null, 0, threadRef, entries]]],
  ];
}

describe('the thread-list query', () => {
  it('asks for Inbox threads with their messages', () => {
    const payload = JSON.stringify(buildThreadListPayload(1_700_000_000_000, 25));
    expect(payload).toContain('[1,null,null,0]');
    expect(payload).toContain('[null,25]');
    expect(payload).toContain('1,1700000000000,0');
  });

  it('describes a thread by its newest message and carries every reference', () => {
    const body = JSON.stringify([
      [
        threadNode('thread-f:1873497444986126337', [
          messageEntry({
            ref: 'msg-f:1873497444986126337',
            atomId: '1a00000000000001',
            ts: 1_700_000_000_000,
            subject: 'First',
            snippet: 'First snippet',
          }),
          messageEntry({
            ref: 'msg-a:r0000000000000000001',
            atomId: '1a00000000000002',
            ts: 1_700_000_060_000,
            subject: 'Newest',
            snippet: 'Newest snippet',
          }),
        ]),
      ],
    ]);

    const snapshot = parseThreadListSnapshot(body, 1_700_000_100_000)!;
    expect(snapshot).not.toBeNull();
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.messages[0]).toMatchObject({
      id: '1a00000000000002',
      threadId: '1a00000000000002',
      threadRef: 'thread-f:1873497444986126337',
      messageRefs: ['msg-f:1873497444986126337', 'msg-a:r0000000000000000001'],
      from: 'Sender <sender@example.com>',
      subject: 'Newest',
      snippet: 'Newest snippet',
      unread: true,
      category: 'primary',
    });
    expect((snapshot.messages[0].modified as Date).getTime()).toBe(1_700_000_060_000);
    expect(snapshot.asOf).toBe(1_700_000_100_000);
    expect(snapshot.inboxUnreadTotal).toBe(1);
  });

  it('keeps a thread unread while an older message is, and reads its category from the labels', () => {
    const body = JSON.stringify([
      [
        threadNode('thread-f:1873497444986126337', [
          messageEntry({
            labels: ['^all', '^i', '^u', '^smartlabel_promo'],
            atomId: '1a00000000000001',
          }),
          messageEntry({
            labels: ['^all', '^i'],
            atomId: '1a00000000000002',
            ts: 1_700_000_060_000,
          }),
        ]),
      ],
    ]);

    const snapshot = parseThreadListSnapshot(body)!;
    expect(snapshot.messages[0]).toMatchObject({ unread: true, category: 'promotions' });
    expect(snapshot.categoryCounts.get('promotions')).toBe(1);
    expect(snapshot.inboxUnreadTotal).toBe(1);
  });

  it('leaves out threads that are not in the Inbox and never counts a trashed one', () => {
    const body = JSON.stringify([
      [
        threadNode('thread-f:1873497444986126337', [
          messageEntry({ labels: ['^all', '^u'], atomId: '1a00000000000001' }),
        ]),
        threadNode('thread-f:1873497444986126338', [
          messageEntry({ labels: ['^all', '^i', '^k', '^u'], atomId: '1a00000000000002' }),
        ]),
      ],
    ]);

    expect(parseThreadListSnapshot(body)).toBeNull();
  });

  it('returns null for an answer that is not the thread list', () => {
    expect(parseThreadListSnapshot('not json')).toBeNull();
    expect(parseThreadListSnapshot('[]')).toBeNull();
  });
});

describe('readSyncThreadList', () => {
  it('returns null when no /sync/ headers were captured', async () => {
    const fetchImpl = vi.fn();
    const result = await readSyncThreadList({ partition: PARTITION, fetchImpl });
    expect(result).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads the Inbox through the thread-list query', async () => {
    const body = JSON.stringify([[threadNode('thread-f:1873497444986126337', [messageEntry({})])]]);
    const fetchImpl = vi.fn(async () => new Response(body, { status: 200 }));
    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const snapshot = await readSyncThreadList({
      partition: PARTITION,
      fetchImpl,
      now: 1_700_000_100_000,
    });
    expect(snapshot?.messages).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('returns null when Gmail refuses the query', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 403 }));
    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const result = await readSyncThreadList({
      partition: PARTITION,
      fetchImpl,
    });
    expect(result).toBeNull();

    setGmailSyncStateForTest(PARTITION, undefined);
  });
});
