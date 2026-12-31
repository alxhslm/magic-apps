import { describe, it, expect, vi, beforeEach } from 'vitest';
import { app, dialog } from 'electron';

const settings = { askAboutDefaultCalendarApp: true };
const saved: Record<string, unknown> = {};

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  return makeElectronStub();
});

const settingsStore = {
  loadSettings: () => ({ ...settings }),
  saveSetting: (key: string, value: unknown) => {
    saved[key] = value;
  },
};

const { offerToBecomeDefault, promptSetAsDefault } =
  await import('../../../../src/main/owners/default-client/default-client.js');

// The single call site in main.ts passes the real store; every test passes the fake.
const offer = (parentWindow: Parameters<typeof offerToBecomeDefault>[0]) =>
  offerToBecomeDefault(parentWindow, settingsStore);

/** Whether Magical opens the feed links, which is the only thing the claims ask. */
function holdsSchemes(held: boolean): void {
  vi.mocked(app.isDefaultProtocolClient).mockReturnValue(held);
}

/** The message on the last dialog shown. */
function lastMessage(): string {
  const [options] = vi.mocked(dialog.showMessageBox).mock.calls.at(-1) as [{ message: string }];
  return options.message;
}

describe('offerToBecomeDefault', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.askAboutDefaultCalendarApp = true;
    holdsSchemes(false);
    vi.mocked(app.setAsDefaultProtocolClient).mockReturnValue(true);
    for (const key of Object.keys(saved)) delete saved[key];
  });

  it('offers when another app opens feed links', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });

    await offer(null);

    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('webcal');
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('ical');
  });

  it('says nothing when Magical already opens them', async () => {
    holdsSchemes(true);

    await offer(null);

    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('says nothing once the user has asked not to be asked', async () => {
    settings.askAboutDefaultCalendarApp = false;

    await offer(null);

    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('stops asking when the user picks Don’t Ask Again', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 2, checkboxChecked: false });

    await offer(null);

    expect(saved.askAboutDefaultCalendarApp).toBe(false);
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('leaves the question open when the user picks Not Now', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false });

    await offer(null);

    expect(saved.askAboutDefaultCalendarApp).toBeUndefined();
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });
});

/**
 * The menu item, which differs from the launch prompt in one way that matters: it always
 * answers. The user chose it deliberately, so a silent no-op reads as a broken menu.
 */
describe('promptSetAsDefault', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    holdsSchemes(false);
    vi.mocked(app.setAsDefaultProtocolClient).mockReturnValue(true);
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
  });

  it('claims both schemes and says so', async () => {
    await promptSetAsDefault(null);

    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('webcal');
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('ical');
    expect(lastMessage()).toContain('now opens calendar feed links');
  });

  it('says so when Magical already holds them, rather than doing nothing', async () => {
    holdsSchemes(true);

    await promptSetAsDefault(null);

    expect(lastMessage()).toContain('already opens');
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
  });

  it('ignores the Don’t Ask Again setting, unlike the launch prompt', async () => {
    settings.askAboutDefaultCalendarApp = false;

    await promptSetAsDefault(null);

    expect(dialog.showMessageBox).toHaveBeenCalled();
    settings.askAboutDefaultCalendarApp = true;
  });

  it('reports a refusal rather than claiming success', async () => {
    vi.mocked(app.setAsDefaultProtocolClient).mockReturnValue(false);

    await promptSetAsDefault(null);

    expect(lastMessage()).toContain('could not be made');
  });
});
