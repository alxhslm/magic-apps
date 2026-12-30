# Verification codes

How Magimail finds a one-time verification code for the notification banner and the popover hero
band. It reads the email's subject and snippet first. If that finds no code but the message looks
like verification mail, it reads the code Gmail itself displays in the account's Gmail view.

```mermaid
flowchart TD
    A[New or recent unread message] --> B{Verification context?}
    B -->|no| Z[No code]
    B -->|yes| C[Extract from subject and snippet]
    C -->|code found| D[Use the code]
    C -->|none| E[Read Gmail's OTP display]
    E -->|code found| D
    E -->|no code or deadline| Z
```

## Verification context

Both paths need verification context first. The subject or snippet must read like verification mail,
for example by mentioning a verification code, sign-in code, passcode or one-time code. A bare
number is not enough, otherwise receipts, invoices and dates become codes.

This check is separate from finding a code. The fallback needs to recognise verification mail whose
snippet contains no code at all, which is exactly when the fast path returns nothing.

## Fast path: subject and snippet

The fast path uses regexes over the subject, then the snippet. The subject comes first because a
code there is the most precise signal. The patterns cover the common code shapes, and the
disqualification rules reject years, currency, phone numbers, times and account, card, order,
invoice or tracking numbers.

A code found here needs no Gmail view and is available when the poll or cache read arrives.

## Gmail fallback

If the message looks like verification mail but the fast path finds no code, Magimail reads Gmail's
own OTP display. Gmail already has the full message and its own detection; the Atom summary is the
oldest unread message's snippet and the local cache snippet is truncated. The fallback avoids adding
snippet patterns for every sender or decoding message bodies.

The account's Gmail view is woken if it is asleep, routed to the thread, and restored afterwards.
The code is read from the card Gmail displays, never by pressing Copy code or touching the clipboard.

A thread can hold codes for several messages, so the card is matched to the message being announced
or shown, not just to the thread. If the message cannot be identified and more than one card is
present, the reader refuses to choose rather than returning another message's code. Gmail can also
render more than one node for a card, with only one carrying the code, so the reader looks for the
node that actually holds it.

The lookup waits for Gmail to render the card rather than sleeping for a fixed time. One deadline
covers the whole lookup. If Gmail shows no code or the deadline passes, the current result is kept.

### Leaving the message unread

Routing the view to a thread marks the message read in Gmail. The mailbox source protects the row
while the lookup runs and restores unread before returning the view, using Gmail's own Mark as unread
control with the direct write as fallback. Triage made during the lookup still wins.

### Cache

Lookups are cached per message so the notification hold, hero band and later polls share one result:

- **Found code:** kept in memory for the session.
- **Missed code:** cached for five minutes, so polling cannot move the view back and forth.
- **Unreadable view:** not cached, so a later poll can retry.

## Where the code is used

- **Notifications.** A verification-looking message with no fast-path code holds its banner until
  the lookup ends, then posts once with Copy Code if a code was found. Ordinary messages post
  immediately. See [`notifications.md`](notifications.md#one-time-verification-codes).
- **Hero band.** The popover shows the newest recent unread verification code. A newer
  verification-looking message is looked up before falling back to an older message's fast-path
  code. See [`menu-bar.md`](menu-bar.md#verification-code-hero-band).
- **Drift canary.** The Gmail OTP hook is checked through read verification threads without opening
  unread mail or pressing Copy code. See
  [`../shared/dom-labels.md`](../shared/dom-labels.md#drift-canary).
