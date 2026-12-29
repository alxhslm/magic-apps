import { describe, expect, it } from 'vitest';
import {
  TOTP_DERIVE_EXPRESSION,
  TOTP_OPTION_TEXT,
  createPageClient,
  opRefs,
  signInWithOnePassword,
} from './sign-in.mjs';
import { ArgumentError } from '../checks/calendar-sync.mjs';

/** A page that answers every step of the sign-in and records what the flow asked it to do. */
function fakePage({ fillOk = true, landed = true } = {}) {
  const fills = [];
  const clicks = [];
  const sends = [];
  const questions = [];

  const page = {
    fills,
    clicks,
    sends,
    questions,
    async send(method, params) {
      sends.push({ method, params });
      if (method === 'Browserless.loadSecret') {
        return fillOk ? { ok: true } : { ok: false, error: 'CredentialNotResolved' };
      }
      if (method === 'Browserless.clearSecrets') return { ok: true };
      return {};
    },
    async evaluate(expression, options = {}) {
      questions.push({ expression, options });
      if (expression === TOTP_DERIVE_EXPRESSION) return JSON.stringify({ ok: true, length: 6 });
      if (/location\.host !== 'accounts\.google\.com'/.test(expression)) return landed;
      return true;
    },
    async click(options) {
      clicks.push(options);
      return true;
    },
    async wait() {
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
  };
  return page;
}

describe('the 1Password references', () => {
  it('builds the three field references from a Vault/Item path', () => {
    expect(opRefs('Magic Apps/Google')).toEqual({
      username: 'op://Magic Apps/Google/username',
      password: 'op://Magic Apps/Google/password',
      otp: 'op://Magic Apps/Google/one-time password',
    });
  });

  it('accepts a path already spelled op://', () => {
    expect(opRefs('op://Magic Apps/Google').username).toBe('op://Magic Apps/Google/username');
  });

  it('refuses an empty item path', () => {
    expect(() => opRefs('')).toThrow(ArgumentError);
    expect(() => opRefs('   ')).toThrow(ArgumentError);
  });
});

describe('deriving the TOTP code in the page', () => {
  it('writes a 6-digit code into the field and reports only its shape', async () => {
    const field = {
      value: 'otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&digits=6&period=30',
      focused: false,
      events: [],
      focus() {
        this.focused = true;
      },
      dispatchEvent(event) {
        this.events.push(event.type);
      },
    };
    const evaluate = new Function(
      'document',
      'crypto',
      'Event',
      'URL',
      `return ${TOTP_DERIVE_EXPRESSION}`,
    );
    const raw = await evaluate(
      { querySelector: () => field },
      globalThis.crypto,
      class Event {
        constructor(type) {
          this.type = type;
        }
      },
      globalThis.URL,
    );
    const result = JSON.parse(raw);

    expect(result).toEqual({ ok: true, length: 6 });
    expect(field.value).toMatch(/^[0-9]{6}$/);
    expect(field.focused).toBe(true);
    expect(field.events).toEqual(['input', 'change']);
  });

  it('reports a failure when there is no field to fill', async () => {
    const evaluate = new Function(
      'document',
      'crypto',
      'Event',
      'URL',
      `return ${TOTP_DERIVE_EXPRESSION}`,
    );
    const raw = await evaluate(
      { querySelector: () => null },
      globalThis.crypto,
      class Event {},
      globalThis.URL,
    );

    expect(JSON.parse(raw)).toEqual({ ok: false, length: 0 });
  });
});

describe('signing in through 1Password', () => {
  it('fills username, password and one-time password, picks the authenticator option and clears secrets', async () => {
    const page = fakePage();
    const lines = [];

    const result = await signInWithOnePassword(page, {
      item: 'Magic Apps/Google',
      log: (...args) => lines.push(args.join(' ')),
    });

    expect(result).toEqual({ ok: true });
    const fills = page.sends.filter((entry) => entry.method === 'Browserless.loadSecret');
    expect(fills.map((entry) => entry.params.ref)).toEqual([
      'op://Magic Apps/Google/username',
      'op://Magic Apps/Google/password',
      'op://Magic Apps/Google/one-time password',
    ]);
    expect(fills.map((entry) => entry.params.targetSelector)).toEqual([
      '#identifierId',
      'input[type="password"]',
      '#totpPin',
    ]);
    expect(page.clicks.map((entry) => entry.selector ?? entry.text)).toEqual([
      '#identifierNext',
      '#passwordNext',
      TOTP_OPTION_TEXT,
      '#totpNext',
    ]);
    expect(page.sends.map((entry) => entry.method)).toContain('Browserless.clearSecrets');
    expect(lines.join('\n')).toContain('Signed the test account in through 1Password');
    expect(lines.join('\n')).not.toContain('JBSWY3DPEHPK3PXP');
  });

  it('stops and names the selector when a 1Password fill is refused', async () => {
    const page = fakePage({ fillOk: false });

    await expect(
      signInWithOnePassword(page, { item: 'Magic Apps/Google', timeoutMs: 20 }),
    ).rejects.toThrow(/1Password fill into #identifierId failed \(CredentialNotResolved\)/);
    expect(page.sends.map((entry) => entry.method)).not.toContain('Browserless.clearSecrets');
  });

  it('does not lift capture protection when the page never leaves the sign-in flow', async () => {
    const page = fakePage({ landed: false });

    await expect(
      signInWithOnePassword(page, {
        item: 'Magic Apps/Google',
        timeoutMs: 20,
        signedInTimeoutMs: 20,
      }),
    ).rejects.toThrow(/timed out waiting for the signed-in page/);
    expect(page.sends.map((entry) => entry.method)).not.toContain('Browserless.clearSecrets');
  });

  it('exposes a page client the flow can drive', () => {
    const client = createPageClient({});

    expect(typeof client.send).toBe('function');
    expect(typeof client.evaluate).toBe('function');
    expect(typeof client.click).toBe('function');
    expect(typeof client.wait).toBe('function');
  });
});
