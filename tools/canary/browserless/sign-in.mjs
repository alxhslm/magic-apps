/**
 * sign-in.mjs
 *
 * Signs the burner account in to Google inside a Browserless cloud session, so the cloud run
 * needs no saved profile: each run signs in fresh from the 1Password service account connected to
 * Browserless (`integrationId` on the connection URL).
 *
 * Three things about Google's sign-in page shape this flow. The account's default second factor
 * is a push prompt, so the flow picks "Get a verification code from the Google Authenticator app"
 * and fills a TOTP code instead. `Browserless.loadSecret` types a 1Password one-time-password
 * field as its raw otpauth value rather than a 6-digit code, so the code is derived in the page
 * from the value `loadSecret` filled and written back into the field; the script returns only
 * whether a code of the right shape was written, never the secret or the code. And a fill locks
 * the session's capture channels until `Browserless.clearSecrets`, so that is called once the
 * password field has left the page and the checks can read again.
 *
 * Nothing here returns, logs or throws a secret: the `op://` references name vault and item
 * fields, not values.
 */
import { ArgumentError, sendCdp } from '../checks/calendar-sync.mjs';

const noop = () => {};

/** The sign-in page the flow starts on. */
export const SIGN_IN_ORIGIN = 'https://accounts.google.com/';

/** The field names the flow resolves out of the burner's 1Password login item. */
export const OP_FIELDS = Object.freeze({
  username: 'username',
  password: 'password',
  otp: 'one-time password',
});

/** The selectors Google's sign-in page uses at each step. */
export const SIGN_IN_SELECTORS = Object.freeze({
  identifier: '#identifierId',
  identifierNext: '#identifierNext',
  password: 'input[type="password"]',
  passwordNext: '#passwordNext',
  totp: '#totpPin',
  totpNext: '#totpNext',
});

/** How long one step of the sign-in may take. */
const STEP_TIMEOUT_MS = 15_000;

/** How long the redirect to the signed-in page may take. */
const SIGNED_IN_TIMEOUT_MS = 20_000;

/** How long the flow waits before clicking a button whose page is still settling. */
const SETTLE_MS = 400;

/** Matches the 2-Step Verification choice that requests an authenticator code. */
export const TOTP_OPTION_TEXT = /Google Authenticator/i;

/**
 * Builds the `op://` references for the burner login item from a `Vault/Item` path.
 *
 * Accepts a path already spelled `op://Vault/Item` as well, so an environment variable can carry
 * either spelling.
 */
export function opRefs(item) {
  const path = String(item ?? '')
    .trim()
    .replace(/^op:\/\//, '');
  if (!path) throw new ArgumentError('the 1Password item for the burner login is not set');
  return {
    username: `op://${path}/${OP_FIELDS.username}`,
    password: `op://${path}/${OP_FIELDS.password}`,
    otp: `op://${path}/${OP_FIELDS.otp}`,
  };
}

/**
 * In-page derivation of a 6-digit TOTP code from the otpauth value `loadSecret` filled into
 * `#totpPin`, written back into the same field.
 *
 * Returns only `{ ok, length }` so neither the secret nor the code crosses back to the driver.
 */
export const TOTP_DERIVE_EXPRESSION = `(async () => {
  const el = document.querySelector(${JSON.stringify(SIGN_IN_SELECTORS.totp)});
  if (!el) return JSON.stringify({ ok: false, length: 0 });
  const value = (el.value || '').trim();
  let secret = value;
  let digits = 6;
  let period = 30;
  let hash = 'SHA-1';
  if (value.startsWith('otpauth://')) {
    const uri = new URL(value);
    secret = uri.searchParams.get('secret') || '';
    digits = parseInt(uri.searchParams.get('digits') || '6', 10);
    period = parseInt(uri.searchParams.get('period') || '30', 10);
    const algorithm = (uri.searchParams.get('algorithm') || 'SHA1').toUpperCase();
    hash = algorithm === 'SHA256' ? 'SHA-256' : algorithm === 'SHA512' ? 'SHA-512' : 'SHA-1';
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.replace(/=+$/g, '').toUpperCase();
  let bits = '';
  for (const ch of clean) {
    const index = alphabet.indexOf(ch);
    if (index >= 0) bits += index.toString(2).padStart(5, '0');
  }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Math.floor(Date.now() / 1000 / period);
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, buffer));
  const offset = signature[signature.length - 1] & 0xf;
  const code =
    (((signature[offset] & 0x7f) << 24) |
      (signature[offset + 1] << 16) |
      (signature[offset + 2] << 8) |
      signature[offset + 3]) %
    10 ** digits;
  const out = String(code).padStart(digits, '0');
  el.focus();
  el.value = out;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return JSON.stringify({ ok: /^[0-9]{6}$/.test(out), length: out.length });
})()`;

/** Wraps a page socket with the command, evaluation, mouse-click and wait helpers the flow uses. */
export function createPageClient(ws) {
  async function send(method, params = {}) {
    const reply = await sendCdp(ws, method, params);
    if (reply.error) throw new Error(`${method} failed: ${reply.error.message}`);
    return reply.result ?? {};
  }

  async function evaluate(expression, { awaitPromise = false } = {}) {
    const { result } = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    return result?.value ?? null;
  }

  async function clickAt(x, y) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  /** The centre of the first visible element matching a selector or an inner-text pattern. */
  async function targetOf({ selector = null, text = null } = {}) {
    const selectorJson = JSON.stringify(selector);
    const textSource = text ? JSON.stringify(text.source) : 'null';
    const textFlags = text ? JSON.stringify(text.flags) : 'null';
    const raw = await evaluate(`JSON.stringify((() => {
      const selector = ${selectorJson};
      const pattern = ${textSource} === null ? null : new RegExp(${textSource}, ${textFlags});
      const candidates = pattern
        ? [...document.querySelectorAll('[role=link], [role=button], button, a')].filter((el) => pattern.test(el.innerText || ''))
        : [document.querySelector(selector)].filter(Boolean);
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        }
      }
      return null;
    })())`);
    return JSON.parse(raw || 'null');
  }

  async function click(options) {
    const target = await targetOf(options);
    if (!target) return false;
    await clickAt(target.x, target.y);
    return true;
  }

  return {
    send,
    evaluate,
    click,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * Signs the burner in on a page that has opened `SIGN_IN_ORIGIN`.
 *
 * `page` is what `createPageClient` returns, or a stand-in with the same four methods. Resolves
 * `{ ok: true }` once the page has left Google's sign-in flow and capture protection is lifted,
 * and throws this module's own wording when a step does not appear or the fill is refused.
 */
export async function signInWithOnePassword(
  page,
  { item, timeoutMs = STEP_TIMEOUT_MS, signedInTimeoutMs = SIGNED_IN_TIMEOUT_MS, log = noop } = {},
) {
  const refs = opRefs(item);
  const { send, evaluate, click, wait } = page;

  async function waitFor(expression, description, ms = timeoutMs) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return true;
      await wait(SETTLE_MS);
    }
    throw new Error(`sign-in timed out waiting for ${description}`);
  }

  async function fill(ref, selector) {
    const { ok, error } = await send('Browserless.loadSecret', {
      ref,
      targetSelector: selector,
    });
    if (!ok) {
      throw new Error(`the 1Password fill into ${selector} failed (${error || 'unknown error'})`);
    }
  }

  log('Signing the burner in through 1Password...');

  await waitFor(
    `!!document.querySelector(${JSON.stringify(SIGN_IN_SELECTORS.identifier)})`,
    'the email field',
  );
  await fill(refs.username, SIGN_IN_SELECTORS.identifier);
  await wait(SETTLE_MS);
  if (!(await click({ selector: SIGN_IN_SELECTORS.identifierNext }))) {
    throw new Error('the Next button after the email field was not found');
  }

  const passwordReady = `(() => {
    const el = document.querySelector(${JSON.stringify(SIGN_IN_SELECTORS.password)});
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && !el.disabled;
  })()`;
  await waitFor(passwordReady, 'the password field');
  await fill(refs.password, SIGN_IN_SELECTORS.password);
  await wait(SETTLE_MS);
  if (!(await click({ selector: SIGN_IN_SELECTORS.passwordNext }))) {
    throw new Error('the Next button after the password field was not found');
  }

  await waitFor(
    `/challenge\\/selection/.test(location.pathname) && /Google Authenticator/i.test(document.body ? document.body.innerText : '')`,
    'the 2-Step Verification choices',
  );
  await wait(500);
  if (!(await click({ text: TOTP_OPTION_TEXT }))) {
    throw new Error('the Google Authenticator option was not found');
  }

  await waitFor(
    `!!document.querySelector(${JSON.stringify(SIGN_IN_SELECTORS.totp)})`,
    'the verification code field',
  );
  await fill(refs.otp, SIGN_IN_SELECTORS.totp);
  await wait(300);
  const derived = JSON.parse(
    (await evaluate(TOTP_DERIVE_EXPRESSION, { awaitPromise: true })) || '{}',
  );
  if (!derived.ok) {
    throw new Error('the verification code could not be derived from the 1Password field');
  }
  await wait(300);
  if (!(await click({ selector: SIGN_IN_SELECTORS.totpNext }))) {
    throw new Error('the Next button after the verification code was not found');
  }

  await waitFor(
    `location.host !== 'accounts.google.com' || !/\\/v3\\/signin/.test(location.pathname)`,
    'the signed-in page',
    signedInTimeoutMs,
  );
  log('✓ Signed the burner in through 1Password');

  // Capture protection lifts once the filled password field has left the page. A page that still
  // shows it keeps protection on rather than lifting it over a field that might hold a value.
  const formGone = await waitFor(
    `!document.querySelector(${JSON.stringify(SIGN_IN_SELECTORS.password)})`,
    'the sign-in form to leave the page',
    10_000,
  ).catch(() => false);
  if (formGone) {
    const cleared = await send('Browserless.clearSecrets', {});
    if (cleared.ok === false) {
      log(`! Capture protection stayed on (${cleared.error || 'unknown error'})`);
    }
  }
  return { ok: true };
}
