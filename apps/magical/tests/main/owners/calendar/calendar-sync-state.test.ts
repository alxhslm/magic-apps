import { describe, it, expect, vi, beforeEach } from 'vitest';
import { session } from 'electron';
import {
  observeSyncState,
  syncStateFor,
  setSyncStateForTest,
} from '../../../../src/main/owners/calendar/calendar-sync-state.js';

type BeforeRequestListener = (
  details: Electron.OnBeforeRequestListenerDetails,
  callback: (response: Electron.CallbackResponse) => void,
) => void;
type CompletedListener = (details: Electron.OnCompletedListenerDetails) => void;

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  return makeElectronStub();
});

describe('calendar-sync-state', () => {
  const partition = 'persist:test_partition';

  beforeEach(() => {
    vi.clearAllMocks();
    setSyncStateForTest(partition, undefined);
  });

  it('captures POST sync.sync state on beforeRequest', () => {
    const stop = observeSyncState(partition);
    const mockSes = session.fromPartition(partition);
    const calls = vi.mocked(mockSes.webRequest.onBeforeRequest).mock.calls as unknown as [
      unknown,
      BeforeRequestListener | null,
    ][];
    const listener = calls[0]?.[1];
    expect(listener).toBeDefined();

    const envelope = [[null, 'token123', null, null, null], 20000];
    const encodedEnvelope = encodeURIComponent(JSON.stringify(envelope));
    const body = `f.req=${encodedEnvelope}&cwuik=10&hl=en-GB&secid=abc`;

    const callback = vi.fn();
    listener!(
      {
        url: 'https://calendar.google.com/calendar/u/0/sync.sync',
        method: 'POST',
        uploadData: [{ bytes: Buffer.from(body, 'utf8') }],
      } as unknown as Electron.OnBeforeRequestListenerDetails,
      callback,
    );

    expect(callback).toHaveBeenCalledWith({ cancel: false });
    const captured = syncStateFor(partition);
    expect(captured).toBeDefined();
    expect(captured?.url).toBe('https://calendar.google.com/calendar/u/0/sync.sync');
    expect(captured?.params).toBe('cwuik=10&hl=en-GB&secid=abc');

    stop();
  });

  it('notifies onMutation when a POST sync request completes successfully', () => {
    const onMutation = vi.fn();
    const stop = observeSyncState(partition, onMutation);
    const mockSes = session.fromPartition(partition);
    const calls = vi.mocked(mockSes.webRequest.onCompleted).mock.calls as unknown as [
      unknown,
      CompletedListener | null,
    ][];
    const onCompleted = calls[0]?.[1];
    expect(onCompleted).toBeDefined();

    onCompleted!({
      url: 'https://calendar.google.com/calendar/u/0/sync.sync',
      method: 'POST',
      statusCode: 200,
      webContentsId: 12,
    } as unknown as Electron.OnCompletedListenerDetails);

    expect(onMutation).toHaveBeenCalledTimes(1);

    // Non-200 or non-POST should not trigger
    onCompleted!({
      url: 'https://calendar.google.com/calendar/u/0/sync.sync',
      method: 'GET',
      statusCode: 200,
      webContentsId: 12,
    } as unknown as Electron.OnCompletedListenerDetails);
    expect(onMutation).toHaveBeenCalledTimes(1);

    onCompleted!({
      url: 'https://calendar.google.com/calendar/u/0/sync.sync',
      method: 'POST',
      statusCode: 500,
      webContentsId: 12,
    } as unknown as Electron.OnCompletedListenerDetails);
    expect(onMutation).toHaveBeenCalledTimes(1);

    stop();
    expect(mockSes.webRequest.onBeforeRequest).toHaveBeenCalledWith(expect.any(Object), null);
    expect(mockSes.webRequest.onCompleted).toHaveBeenCalledWith(expect.any(Object), null);
  });

  it('ignores a completion that did not come from the account view', () => {
    // The poller's own Tasks read is a POST to the same RPC, made by the main process and
    // therefore carrying no WebContents. Counting it made every poll trigger the next
    // one; see the comment in `observeSyncState`.
    const onMutation = vi.fn();
    const stop = observeSyncState(partition, onMutation);
    const mockSes = session.fromPartition(partition);
    const calls = vi.mocked(mockSes.webRequest.onCompleted).mock.calls as unknown as [
      unknown,
      CompletedListener | null,
    ][];
    const onCompleted = calls[0]?.[1];
    expect(onCompleted).toBeDefined();

    onCompleted!({
      url: 'https://tasks-pa.clients6.google.com/$rpc/google.internal.tasks.v1.TasksApiService/Sync',
      method: 'POST',
      statusCode: 200,
    } as unknown as Electron.OnCompletedListenerDetails);

    expect(onMutation).not.toHaveBeenCalled();
    stop();
  });
});
