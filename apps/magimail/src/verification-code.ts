/**
 * Extraction of one-time verification codes (OTPs) from email subjects and snippets.
 */

export interface ExtractedVerificationCode {
  /** The extracted verification code (e.g. "849201" or "G-123456"). */
  code: string;
  /** Service or sender name if identifiable (e.g. "GitHub", "Google", "Stripe"). */
  service?: string;
}

/** Trigger terms that indicate an email is conveying a one-time verification code. */
const VERIFICATION_CONTEXT_REGEX =
  /\b(?:(?:verification|security|confirmation|login|sign[- ]in|auth(?:entication)?)\s+(?:code|token)|access\s+code|one[- ]time\s+(?:passcode|password|code|token)|passcode|otp|pin|guard\s+code|verify\s+your\s+(?:account|identity|email)|to\s+verify\s+your|(?:use|enter)\s+(?:this\s+)?(?:code|token)|your\s+(?:code|token)\s+is|(?:is\s+your|your|here\s+is\s+the|the)\s+(?:[A-Za-z0-9-]+\s+)?code|(?:is\s+your|here\s+is\s+the)\s+(?:[A-Za-z0-9-]+\s+)?token)\b/i;

/**
 * Narrower terms for deciding whether a message is worth a Gmail OTP lookup.
 *
 * The extractor's context check is broad so it can catch varied wording when a
 * code is already present; using it to trigger a Gmail route also matches promo
 * codes, order codes and bare PINs. The fallback needs a code-specific phrase.
 */
const FALLBACK_VERIFICATION_CONTEXT_REGEX =
  /\b(?:(?:verification|security|confirmation|login|sign[- ]in|authentication|auth)\s+(?:code|token|passcode|pin)|access\s+code|one[- ]time\s+(?:passcode|password|code|token)|passcode|otp|guard\s+code|verify\s+your\s+(?:account|identity|email)|to\s+verify\s+your|use\s+this\s+(?:code|token)|enter\s+this\s+(?:code|token)|your\s+(?:verification|security|login|sign[- ]in|confirmation|one[- ]time|access)\s+(?:code|token|passcode|pin)|your\s+code\s+is)\b/i;

const CODE_TRIGGER_PHRASE =
  '\\b(?:(?:verification|security|confirmation|login|sign[- ]in|auth(?:entication)?)\\s+(?:code|token)|access\\s+code|one[- ]time\\s+(?:passcode|password|code|token)|passcode|otp|pin|(?:your|enter\\s+(?:this\\s+)?)\\s*(?:code|token)|code|token)';

/** Phrases that indicate the code follows in the same sentence. */
const CODE_AFTER_REGEX = new RegExp(
  `${CODE_TRIGGER_PHRASE}(?:[^\\n\\r]{0,80}?(?:is\\s*:?|:\\s*|[-–—]\\s*))?\\s*[:\\s#]*([A-Z]{1,3}-[0-9]{4,8}|[0-9]{3,4}[-\\s][0-9]{3,4}|[0-9]{4,8}|[A-Z0-9]{5,8})\\b`,
  'gi',
);

/**
 * Codes in the sentence after the trigger (e.g. "logging in. 298234").
 * Requires at least five digits and a fragment boundary to avoid matching
 * counts like "3000 Accounts" or "50000 orders".
 */
const CODE_AFTER_SENTENCE_REGEX = new RegExp(
  `${CODE_TRIGGER_PHRASE}[^\\n\\r]{0,80}?\\.\\s+([A-Z]{1,3}-[0-9]{4,8}|[0-9]{5,8})\\b`,
  'gi',
);

/** Returns true when `after` ends the fragment rather than continuing a phrase. */
function endsFragment(after: string): boolean {
  if (/^[ \t]*[\r\n]/.test(after)) {
    return true;
  }
  const next = after.replace(/^[ \t]+/, '');
  // Checked here rather than in the regex because /i makes [A-Z] case-insensitive.
  return next === '' || /^[.,;:!?)\]"'*`]/.test(next) || /^[A-Z]/.test(next);
}

/** Phrases that indicate the code is right before (e.g. "849201 is your GitHub verification code"). */
const CODE_BEFORE_REGEX =
  /\b([A-Z]{1,3}-[0-9]{4,8}|[0-9]{3,4}[-\s][0-9]{3,4}|[0-9]{4,8}|[A-Z0-9]{5,8})\b\s+(?:is\s+your|is\s+the|is\s+a)\s+(?:[A-Za-z0-9\s-]*\s+)?(?:verification|security|confirmation|login|sign[- ]in|access|auth|passcode|otp|code|token)/i;

/** Prefixed codes like G-123456. */
const PREFIXED_CODE_REGEX = /\b([A-Z]{1,3}-[0-9]{4,8})\b/;

/** Extract sender or service name from an email's "From" field. */
export function extractServiceName(from?: string): string | undefined {
  if (!from) return undefined;
  const trimmed = from.trim();
  if (!trimmed) return undefined;

  // e.g. "GitHub" <noreply@github.com> or GitHub <noreply@github.com>
  const nameMatch = /^"?([^"<]+)"?\s*</.exec(trimmed);
  if (nameMatch && nameMatch[1]) {
    const name = nameMatch[1].trim();
    if (name && !name.includes('@')) {
      return name;
    }
  }

  // Extract from domain: noreply@github.com -> GitHub
  const emailMatch = /@([a-zA-Z0-9.-]+)\.([a-zA-Z]{2,})/.exec(trimmed);
  if (emailMatch && emailMatch[1]) {
    const parts = emailMatch[1].split('.');
    const domainPart = parts.length > 1 ? parts[parts.length - 2] : parts[0];
    if (domainPart && domainPart.length > 2) {
      return domainPart.charAt(0).toUpperCase() + domainPart.slice(1);
    }
  }

  return undefined;
}

/** Strips the zero-width characters senders and Gmail insert into code text. */
function cleanCodeText(value?: string): string {
  return (value ?? '').replace(/[\u200B-\u200D\uFEFF\u00AD]|\u034F/g, '');
}

/** Whether the subject or snippet reads like a verification email, with or without a code. */
export function looksLikeVerificationEmail(subject?: string, snippet?: string): boolean {
  const combined = `${cleanCodeText(subject)} ${cleanCodeText(snippet)}`.trim();
  return FALLBACK_VERIFICATION_CONTEXT_REGEX.test(combined);
}

/**
 * Normalises the code text Gmail displays in its OTP card.
 *
 * Gmail separates the displayed digits with spaces in the card's accessible name,
 * so this removes whitespace before matching the same code shapes as the extractor.
 */
export function normalizeDisplayedVerificationCode(raw: string): string | null {
  const cleaned = String(raw ?? '').replace(/[\s\u200B-\u200D\uFEFF\u00AD]|\u034F/g, '');
  if (!cleaned) return null;
  if (/^[A-Z]{1,3}-[0-9]{4,8}$/i.test(cleaned)) return cleaned.toUpperCase();
  if (/^[0-9]{4,8}$/.test(cleaned)) return cleaned;
  if (/^[A-Z0-9]{5,8}$/i.test(cleaned)) {
    const upper = cleaned.toUpperCase();
    if (/[0-9]/.test(upper) && /[A-Z]/.test(upper)) return upper;
  }
  return null;
}

function cleanCandidateCode(raw: string): string | null {
  const cleaned = raw.trim();

  // If it's a prefixed code like G-123456, keep as is
  if (/^[A-Z]{1,3}-[0-9]{4,8}$/.test(cleaned)) {
    return cleaned;
  }

  // Normalize hyphen or space separated digit codes: 123-456 or 123 456 -> 123456
  const normalizedDigits = cleaned.replace(/[-\s]/g, '');
  if (/^[0-9]{4,8}$/.test(normalizedDigits)) {
    // False positive guard: standalone current/recent years when 4 digits
    if (normalizedDigits.length === 4) {
      const num = parseInt(normalizedDigits, 10);
      if (num >= 2000 && num <= 2035) {
        return null;
      }
    }
    return normalizedDigits;
  }

  // Alphanumeric code (5-8 uppercase/digits, must contain at least one digit and one letter)
  if (/^[A-Z0-9]{5,8}$/.test(cleaned)) {
    const hasDigit = /[0-9]/.test(cleaned);
    const hasLetter = /[A-Z]/.test(cleaned);
    if (hasDigit && hasLetter) {
      return cleaned;
    }
  }

  return null;
}

/** Returns the first regex match in `text` that passes cleaning and disqualification checks. */
function firstUsableCode(
  text: string,
  regex: RegExp,
  accept?: (after: string) => boolean,
): string | null {
  for (const match of text.matchAll(regex)) {
    const raw = match[1];
    if (!raw) continue;

    const code = cleanCandidateCode(raw);
    if (!code) continue;

    const index = (match.index ?? 0) + match[0].lastIndexOf(raw);
    if (isDisqualified(text, index, raw.length)) continue;
    if (accept && !accept(text.slice(index + raw.length))) continue;

    return code;
  }

  return null;
}

function isDisqualified(text: string, matchIndex: number, matchLength: number): boolean {
  // Check account, card, order, invoice, or tracking label (e.g. "Account ending: 12345", "Order #948201")
  const before = text.slice(Math.max(0, matchIndex - 25), matchIndex);
  if (/(?:ending|account|card|order|invoice|tracking)\s*[:#]?\s*$/i.test(before)) {
    return true;
  }

  // Check currency prefix
  if (matchIndex > 0) {
    const prevChar = text[matchIndex - 1];
    if (prevChar === '$' || prevChar === '€' || prevChar === '£' || prevChar === '¥') {
      return true;
    }
  }

  // Check currency suffix or units
  const after = text.slice(matchIndex + matchLength, matchIndex + matchLength + 10);
  if (/^\s*(?:USD|EUR|GBP|AUD|CAD|JPY|cents?|dollars?|km|miles?|px|pt)\b/i.test(after)) {
    return true;
  }

  // Check phone number syntax like (123) 456-7890
  const surround = text.slice(Math.max(0, matchIndex - 5), matchIndex + matchLength + 10);
  if (/\b\d{3}[-.)]\s*\d{3}[-.]\d{4}\b/.test(surround)) {
    return true;
  }

  // Check time format: digit(s) before or after colon (e.g. 12:34)
  if (matchIndex > 1 && /\d:$/.test(text.slice(0, matchIndex))) {
    return true;
  }
  if (
    matchIndex + matchLength < text.length &&
    text[matchIndex + matchLength] === ':' &&
    /\d/.test(text[matchIndex + matchLength + 1] ?? '')
  ) {
    return true;
  }

  return false;
}

/**
 * Extracts a one-time verification code from an email's subject, snippet, and sender.
 */
export function extractVerificationCode(
  subject?: string,
  snippet?: string,
  from?: string,
): ExtractedVerificationCode | null {
  const subj = cleanCodeText(subject);
  const snip = cleanCodeText(snippet);
  const combined = `${subj} ${snip}`.trim();

  // Guard: email must contain verification context
  if (!VERIFICATION_CONTEXT_REGEX.test(combined)) {
    return null;
  }

  const service = extractServiceName(from);

  // 1. Check subject first (higher precision, less noise)
  if (subj) {
    // Check CODE_BEFORE_REGEX in subject (e.g. "849201 is your GitHub verification code")
    const beforeMatch = CODE_BEFORE_REGEX.exec(subj);
    if (beforeMatch && beforeMatch[1]) {
      const code = cleanCandidateCode(beforeMatch[1]);
      const matchIndex = beforeMatch.index + beforeMatch[0].indexOf(beforeMatch[1]);
      if (code && !isDisqualified(subj, matchIndex, beforeMatch[1].length)) {
        return { code, service };
      }
    }

    // Check CODE_AFTER_REGEX in subject (e.g. "Your verification code: 849201")
    const afterCode = firstUsableCode(subj, CODE_AFTER_REGEX);
    if (afterCode) {
      return { code: afterCode, service };
    }

    const sentenceCode = firstUsableCode(subj, CODE_AFTER_SENTENCE_REGEX, endsFragment);
    if (sentenceCode) {
      return { code: sentenceCode, service };
    }

    // Check PREFIXED_CODE_REGEX in subject (e.g. "G-123456")
    const prefixMatch = PREFIXED_CODE_REGEX.exec(subj);
    if (prefixMatch && prefixMatch[1]) {
      const code = cleanCandidateCode(prefixMatch[1]);
      const matchIndex = prefixMatch.index + prefixMatch[0].indexOf(prefixMatch[1]);
      if (code && !isDisqualified(subj, matchIndex, prefixMatch[1].length)) {
        return { code, service };
      }
    }

    // Direct standalone code at the beginning of the subject if the subject is a verification email
    // e.g. "491823 - Slack confirmation" or "[491823] verification code"
    const leadingCodeMatch = /^\[?([0-9]{4,8}|[0-9]{3,4}[-\s][0-9]{3,4})\]?\b/.exec(subj);
    if (leadingCodeMatch && leadingCodeMatch[1]) {
      const code = cleanCandidateCode(leadingCodeMatch[1]);
      const matchIndex = leadingCodeMatch.index + leadingCodeMatch[0].indexOf(leadingCodeMatch[1]);
      if (code && !isDisqualified(subj, matchIndex, leadingCodeMatch[1].length)) {
        return { code, service };
      }
    }
  }

  // 2. Check snippet
  if (snip) {
    const afterCode = firstUsableCode(snip, CODE_AFTER_REGEX);
    if (afterCode) {
      return { code: afterCode, service };
    }

    const sentenceCode = firstUsableCode(snip, CODE_AFTER_SENTENCE_REGEX, endsFragment);
    if (sentenceCode) {
      return { code: sentenceCode, service };
    }

    const beforeMatch = CODE_BEFORE_REGEX.exec(snip);
    if (beforeMatch && beforeMatch[1]) {
      const code = cleanCandidateCode(beforeMatch[1]);
      const matchIndex = beforeMatch.index + beforeMatch[0].indexOf(beforeMatch[1]);
      if (code && !isDisqualified(snip, matchIndex, beforeMatch[1].length)) {
        return { code, service };
      }
    }

    const prefixMatch = PREFIXED_CODE_REGEX.exec(snip);
    if (prefixMatch && prefixMatch[1]) {
      const code = cleanCandidateCode(prefixMatch[1]);
      const matchIndex = prefixMatch.index + prefixMatch[0].indexOf(prefixMatch[1]);
      if (code && !isDisqualified(snip, matchIndex, prefixMatch[1].length)) {
        return { code, service };
      }
    }

    // Fallback: look for colon followed by a 4-8 digit code (e.g. "code is:502828" or "ready: 054328")
    const colonMatches = snip.matchAll(/:\s*([0-9]{4,8})(?![0-9])/g);
    for (const match of colonMatches) {
      if (match[1]) {
        const code = cleanCandidateCode(match[1]);
        const index = match.index + (match[0].length - match[1].length);
        if (code && !isDisqualified(snip, index, match[1].length)) {
          return { code, service };
        }
      }
    }

    // Look for codes isolated by newlines, markdown emphasis, or delimiters (e.g. *975713*, `975713`, or on its own line)
    const isolatedMatches = snip.matchAll(
      /(?:^|[\r\n*`"'])\s*([0-9]{4,8}|[A-Z]{1,3}-[0-9]{4,8})\s*(?:[\r\n*`"']|$)/g,
    );
    for (const match of isolatedMatches) {
      if (match[1]) {
        const code = cleanCandidateCode(match[1]);
        const index = match.index + match[0].indexOf(match[1]);
        if (code && !isDisqualified(snip, index, match[1].length)) {
          return { code, service };
        }
      }
    }
  }

  return null;
}
