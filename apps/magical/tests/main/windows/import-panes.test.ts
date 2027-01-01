import { beforeEach, describe, it, expect, vi, type Mock } from 'vitest';
import type { WebContentsView } from 'electron';
import type { AccountId } from '@magic-apps/core';
import { ImportPanes } from '../../../src/main/windows/import-panes.js';
import { layoutCalendarView } from '../../../src/lib/window-layout.js';
import type { CalendarAccount } from '../../../src/main/owners/accounts/accounts.js';

vi.mock('../../../src/main/platform/ics-import.js', () => ({
  runImport: vi.fn(),
  preparePane: vi.fn(),
  releaseDebugger: vi.fn(),
}));

vi.mock('../../../src/main/platform/webcal-import.js', () => ({
  runWebcalSubscription: vi.fn(),
  prepareWebcalPane: vi.fn(),
}));

vi.mock('../../../src/lib/strings.js', () => ({
  uiString: (key: string) => key,
}));

import { runImport, preparePane, releaseDebugger } from '../../../src/main/platform/ics-import.js';
import {
  runWebcalSubscription,
  prepareWebcalPane,
} from '../../../src/main/platform/webcal-import.js';

const ACCOUNT: CalendarAccount = {
  id: 'account_a' as AccountId,
  name: 'Personal',
  color: '#a855f7',
  partition: 'persist:magical_personal',
};

/** A view whose only live surface the import flow touches: bounds, close and aliveness. */
function fakeView(): WebContentsView {
  return {
    setBounds: vi.fn(),
    webContents: { close: vi.fn(), isDestroyed: () => false },
  } as unknown as WebContentsView;
}

function makePanes() {
  let view: WebContentsView | undefined;
  const switched: AccountId[] = [];
  const workers: WebContentsView[] = [];
  const panes = new ImportPanes({
    findAccount: (id) => (id === 'account_a' ? ACCOUNT : undefined),
    createWorkerView: (_account) => {
      const worker = fakeView();
      workers.push(worker);
      return worker;
    },
    switchAccount: (id) => switched.push(id),
    viewFor: () => view,
    getContentSize: () => [1600, 900],
    sidebarVisible: () => true,
  });
  return {
    panes,
    switched,
    workers,
    setView: (v?: WebContentsView) => {
      view = v;
    },
  };
}

const asMock = (fn: unknown) => fn as Mock;

describe('ImportPanes.importIcsFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a missing-account reason without building a view', async () => {
    const { panes, workers } = makePanes();
    const outcome = await panes.importIcsFile('account_missing' as AccountId, '/tmp/x.ics');
    expect(outcome).toEqual({ kind: 'unconfirmed', reason: 'dialog.ics.reason.accountMissing' });
    expect(workers).toHaveLength(0);
  });

  it('lays the worker out at the account-view bounds and closes it after a confirmed import', async () => {
    const { panes, workers, switched } = makePanes();
    asMock(runImport).mockResolvedValue({ kind: 'imported', imported: 1, total: 1 });

    const outcome = await panes.importIcsFile('account_a' as AccountId, '/tmp/x.ics');

    expect(outcome).toEqual({ kind: 'imported', imported: 1, total: 1 });
    expect(workers).toHaveLength(1);
    expect(workers[0].setBounds).toHaveBeenCalledWith(
      layoutCalendarView(1600, 900, { sidebarVisible: true }),
    );
    expect(runImport).toHaveBeenCalledWith(workers[0], '/tmp/x.ics');
    expect(releaseDebugger).toHaveBeenCalledWith(workers[0]);
    expect(workers[0].webContents.close).toHaveBeenCalled();
    // A confirmed import never falls back to the on-screen pane.
    expect(switched).toHaveLength(0);
  });

  it('reveals the pane on screen when the hidden import is unconfirmed', async () => {
    const { panes, switched, setView } = makePanes();
    const accountView = fakeView();
    setView(accountView);
    asMock(runImport).mockResolvedValue({ kind: 'unconfirmed', reason: 'page changed' });

    const outcome = await panes.importIcsFile('account_a' as AccountId, '/tmp/x.ics');

    expect(outcome).toEqual({ kind: 'unconfirmed', reason: 'page changed' });
    expect(switched).toEqual(['account_a']);
    expect(asMock(preparePane)).toHaveBeenCalledWith(accountView, '/tmp/x.ics');
    expect(releaseDebugger).toHaveBeenCalledWith(accountView);
  });

  it('turns a driving failure into an unconfirmed outcome and reveals the pane', async () => {
    const { panes, switched, setView } = makePanes();
    setView(fakeView());
    asMock(runImport).mockRejectedValue(new Error('boom'));

    const outcome = await panes.importIcsFile('account_a' as AccountId, '/tmp/x.ics');

    expect(outcome).toEqual({ kind: 'unconfirmed', reason: 'dialog.ics.reason.paneUnavailable' });
    // Worker cleanup still ran, and the user is handed the pane to finish by hand.
    expect(switched).toEqual(['account_a']);
    expect(asMock(preparePane)).toHaveBeenCalled();
  });
});

describe('ImportPanes.subscribeWebcal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a missing-account reason without building a view', async () => {
    const { panes, workers } = makePanes();
    const outcome = await panes.subscribeWebcal('account_missing' as AccountId, 'https://feed');
    expect(outcome).toEqual({ kind: 'unconfirmed', reason: 'dialog.webcal.reason.accountMissing' });
    expect(workers).toHaveLength(0);
  });

  it('closes the worker after a successful subscription without falling back', async () => {
    const { panes, workers, switched } = makePanes();
    asMock(runWebcalSubscription).mockResolvedValue({ kind: 'subscribed' });

    const outcome = await panes.subscribeWebcal('account_a' as AccountId, 'https://feed');

    expect(outcome).toEqual({ kind: 'subscribed' });
    expect(workers[0].webContents.close).toHaveBeenCalled();
    expect(switched).toHaveLength(0);
  });

  it('reveals the From URL pane when the hidden subscription is unconfirmed', async () => {
    const { panes, switched, setView } = makePanes();
    const accountView = fakeView();
    setView(accountView);
    asMock(runWebcalSubscription).mockResolvedValue({
      kind: 'unconfirmed',
      reason: 'page changed',
    });

    const outcome = await panes.subscribeWebcal('account_a' as AccountId, 'https://feed');

    expect(outcome).toEqual({ kind: 'unconfirmed', reason: 'page changed' });
    expect(switched).toEqual(['account_a']);
    expect(asMock(prepareWebcalPane)).toHaveBeenCalledWith(accountView, 'https://feed');
  });
});

describe('ImportPanes.revealWebcalPane', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('switches to the account and prepares its view for the pane', async () => {
    const { panes, switched, setView } = makePanes();
    const accountView = fakeView();
    setView(accountView);

    await panes.revealWebcalPane('account_a' as AccountId, 'https://feed');

    expect(switched).toEqual(['account_a']);
    expect(asMock(prepareWebcalPane)).toHaveBeenCalledWith(accountView, 'https://feed');
  });

  it('switches but skips the pane when the account has no live view', async () => {
    const { panes, switched } = makePanes();

    await panes.revealWebcalPane('account_a' as AccountId, 'https://feed');

    expect(switched).toEqual(['account_a']);
    expect(asMock(prepareWebcalPane)).not.toHaveBeenCalled();
  });
});
