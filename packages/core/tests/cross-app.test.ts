import { describe, it, expect } from 'vitest';
import {
  crossAppLink,
  googleCalendarEventLink,
  googleGmailConversationLink,
  googleSchemeDeepLink,
  magimailThreadLink,
  shortCalendarId,
} from '../src/cross-app.js';

describe('crossAppLink', () => {
  it('sends a Gmail inbox link to Magimail', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/0/#inbox')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://inbox',
    });
  });

  it('keeps the thread a Gmail link names', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/0/#inbox/FMfcgzQXKq')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/FMfcgzQXKq',
    });
  });

  it('keeps a thread that sits outside the inbox', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/0/#all/FMfcgzQXKq')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/FMfcgzQXKq',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#label/Work/FMfcgzQXKq')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/FMfcgzQXKq',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#inbox/18fa24b91ac051')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/18fa24b91ac051',
    });
  });

  it('keeps thread permalinks that use query parameters', () => {
    expect(crossAppLink('https://mail.google.com/mail/?view=pt&th=18fa24b91ac051')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/18fa24b91ac051',
    });
    expect(crossAppLink('https://mail.google.com/mail/?view=cv&th=18fa24b91ac051')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/18fa24b91ac051',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/?th=FMfcgzQXKq')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/FMfcgzQXKq',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/?permthid=18fa24b91ac051')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/18fa24b91ac051',
    });
    // The colon is left alone: percent-encoding it produces an id the app cannot open.
    expect(
      crossAppLink('https://mail.google.com/mail/u/0/?permthid=thread-f:1800000000000000'),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1800000000000000',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#thread-f:1800000000000000')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1800000000000000',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#thread-a:r-1800000000000000')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-a:r-1800000000000000',
    });
    expect(
      crossAppLink('https://mail.google.com/mail/u/0/#inbox/FMfcgzQXKq?th=18fa24b91ac051'),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/FMfcgzQXKq',
    });
  });

  it('keeps the query a Gmail search link names, encoded once', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/2/#search/from%3Aboss')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://search?q=from%3Aboss',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#search/50%25')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://search?q=50%25',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#search/%FF')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://search?q=%25FF',
    });
  });

  it('handles search queries specified via searchParams', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/0/?q=from%3Aboss')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://search?q=from%3Aboss',
    });
    expect(crossAppLink('https://mail.google.com/mail/?q=standup')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://search?q=standup',
    });
    expect(crossAppLink('https://calendar.google.com/calendar/r?q=standup')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://search?q=standup',
    });
    expect(crossAppLink('https://calendar.google.com/calendar/u/0/r?q=standup')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://search?q=standup',
    });
  });

  it('turns a Gmail compose link into a prefilled compose link', () => {
    expect(
      crossAppLink(
        'https://mail.google.com/mail/?view=cm&fs=1&to=alex%40corp.com&su=Hello&body=Body',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://compose?to=alex%40corp.com&su=Hello&body=Body',
    });
  });

  it('turns a mailto link encapsulated by Gmail into a compose link', () => {
    expect(
      crossAppLink(
        'https://mail.google.com/mail/?extsrc=mailto&url=mailto%3Aalex%40corp.com%3Fsubject%3DHello%26body%3DWorld%26cc%3Dteam%40corp.com',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://compose?to=alex%40corp.com&subject=Hello&body=World&cc=team%40corp.com',
    });
    expect(
      crossAppLink(
        'https://mail.google.com/mail/u/0/?extsrc=mailto&url=mailto%3Aalex%40corp.com%3Fsubject%3DHello%26body%3DWorld%26cc%3Dteam%40corp.com%26bcc%3Daudit%40corp.com',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink:
        'magimail://compose?to=alex%40corp.com&subject=Hello&body=World&cc=team%40corp.com&bcc=audit%40corp.com',
    });
    expect(
      crossAppLink('https://mail.google.com/mail/?extsrc=mailto&url=mailto%3Aalex%40corp.com'),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://compose?to=alex%40corp.com',
    });
    expect(crossAppLink('https://mail.google.com/mail/?extsrc=mailto')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://compose',
    });
  });

  it('turns a Gmail folder into its own route', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/0/#sent')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://sent',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#snoozed')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://snoozed',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#important')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://important',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#imp')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://important',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/#label/Work')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://label/Work',
    });
  });

  it('turns an add-to-calendar link into a prefilled new event', () => {
    expect(
      crossAppLink(
        'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Standup&dates=20261105T090000Z/20261105T091500Z&location=Room&add=colleague%40example.com',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink:
        'magical://create?action=TEMPLATE&text=Standup&dates=20261105T090000Z%2F20261105T091500Z&location=Room&add=colleague%40example.com',
    });
  });

  it("maps Google's own add-to-calendar host", () => {
    expect(
      crossAppLink(
        'https://www.google.com/calendar/render?action=TEMPLATE&text=Standup&dates=20261105T090000Z/20261105T091500Z',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink:
        'magical://create?action=TEMPLATE&text=Standup&dates=20261105T090000Z%2F20261105T091500Z',
    });
  });

  it('opens the Tasks route on the Calendar host', () => {
    expect(crossAppLink('https://calendar.google.com/calendar/u/0/r/tasks')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://tasks',
    });
  });

  it('keeps a calendar search', () => {
    expect(crossAppLink('https://calendar.google.com/calendar/u/0/r/search?q=standup')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://search?q=standup',
    });
  });

  it('opens a Google Tasks link in Magical', () => {
    expect(crossAppLink('https://tasks.google.com/embed/')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://tasks',
    });
  });

  it('sends a calendar day link to Magical, as midnight on that day', () => {
    // A calendar day is a local date, and Magical reads `at` back with local getters, so the
    // assertion is the round trip rather than a literal instant: the same link must land on
    // the day it named in whatever zone the machine runs.
    const dayOf = (url: string) => {
      const at = new URL(url).searchParams.get('at');
      const date = new Date(at as string);
      return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    };

    const day = crossAppLink('https://calendar.google.com/calendar/u/0/r/day/2026/11/5');
    expect(day?.scheme).toBe('magical');
    expect(dayOf(day!.deepLink)).toBe('2026-11-5');

    const month = crossAppLink('https://calendar.google.com/calendar/u/0/r/month/2026/11');
    expect(dayOf(month!.deepLink)).toBe('2026-11-1');
  });

  it('sends a single event to Magical by its eid', () => {
    expect(
      crossAppLink('https://calendar.google.com/calendar/u/0/r/week/2026/11/5?eid=Y3Jhd2ZvcmQ'),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=reveal',
    });
    expect(
      crossAppLink('https://calendar.google.com/calendar/u/0/r/eventedit/Y3Jhd2ZvcmQ'),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=reveal',
    });
  });

  it('maps calendar RSVP action links to response deep links', () => {
    expect(
      crossAppLink(
        'https://calendar.google.com/calendar/event?action=RESPOND&eid=Y3Jhd2ZvcmQ&rst=1',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=yes',
    });
    expect(
      crossAppLink(
        'https://calendar.google.com/calendar/event?action=RESPOND&eid=Y3Jhd2ZvcmQ&rst=2',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=no',
    });
    expect(
      crossAppLink(
        'https://calendar.google.com/calendar/event?action=RESPOND&eid=Y3Jhd2ZvcmQ&rst=3',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=maybe',
    });
    expect(
      crossAppLink('https://calendar.google.com/calendar/event?action=RESPOND&eid=Y3Jhd2ZvcmQ'),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=reveal',
    });
    expect(
      crossAppLink(
        'https://calendar.google.com/calendar/event?action=RESPOND&eid=Y3Jhd2ZvcmQ&rst=99',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=reveal',
    });
  });

  it('maps duplicate event links to event reveal links', () => {
    expect(
      crossAppLink('https://calendar.google.com/calendar/u/0/r/eventedit/copy/Y3Jhd2ZvcmQ'),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=reveal',
    });
    expect(crossAppLink('https://calendar.google.com/calendar/eventedit/copy/Y3Jhd2ZvcmQ')).toEqual(
      {
        scheme: 'magical',
        deepLink: 'magical://event?eid=Y3Jhd2ZvcmQ&action=reveal',
      },
    );
  });

  it('opens the calendar when the link names nothing more specific', () => {
    expect(crossAppLink('https://calendar.google.com/calendar/u/0/r')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://open',
    });
    expect(crossAppLink('https://calendar.google.com/calendar/u/0/r?authuser=0')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://open',
    });
    expect(crossAppLink('https://google.com/calendar')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://open',
    });
    expect(crossAppLink('https://www.google.com/calendar')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://open',
    });
    expect(crossAppLink('https://mail.google.com/mail/u/0/?authuser=0#inbox')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://inbox',
    });
  });

  it('navigates to unmapped Google Calendar routes', () => {
    expect(crossAppLink('https://calendar.google.com/calendar/u/0/r/settings')).toEqual({
      scheme: 'magical',
      deepLink:
        'magical://navigate?url=https%3A%2F%2Fcalendar.google.com%2Fcalendar%2Fu%2F0%2Fr%2Fsettings',
    });
    expect(
      crossAppLink(
        'https://calendar.google.com/calendar/u/0/r?cid=team%40group.calendar.google.com',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink:
        'magical://navigate?url=https%3A%2F%2Fcalendar.google.com%2Fcalendar%2Fu%2F0%2Fr%3Fcid%3Dteam%2540group.calendar.google.com',
    });
  });

  it('navigates to unmapped Gmail routes', () => {
    expect(crossAppLink('https://mail.google.com/mail/u/0/#settings/labels')).toEqual({
      scheme: 'magimail',
      deepLink:
        'magimail://navigate?url=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F%23settings%2Flabels',
    });
  });

  it('maps calendar-source Gmail links to magimail navigate route', () => {
    expect(
      crossAppLink(
        'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink:
        'magimail://navigate?url=https%3A%2F%2Fmail.google.com%2Fmail%3Fextsrc%3Dcal%26plid%3DACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
    });
    expect(
      crossAppLink(
        'https://mail.google.com/mail/u/0/?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink:
        'magimail://navigate?url=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F%3Fextsrc%3Dcal%26plid%3DACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
    });
  });

  it('drops the message half of a Gmail message permalink', () => {
    // The form Google Calendar writes into event descriptions. Only the thread is a route,
    // and Gmail's own router cannot parse the pipe, so the `msg-f:` half goes.
    expect(
      crossAppLink(
        'https://mail.google.com/mail/#inbox/thread-f:1876779786492597973|msg-f:1876779786492597973',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1876779786492597973',
    });
    // The same link with the pipe percent-encoded, which a fragment keeps as it is.
    expect(
      crossAppLink(
        'https://mail.google.com/mail/u/0/#inbox/thread-f:1876779786492597973%7Cmsg-f:1876779786492597973',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1876779786492597973',
    });
    expect(
      crossAppLink('https://mail.google.com/mail/u/0/?permthid=thread-f:1234|msg-f:1234'),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1234',
    });
  });

  it('leaves every other link alone', () => {
    expect(crossAppLink('https://app.notion.com/p/page')).toBeNull();
    expect(crossAppLink('https://mail.google.com.evil.test/mail/u/0/#inbox')).toBeNull();
    expect(crossAppLink('mailto:alex@corp.com')).toBeNull();
    expect(crossAppLink('not a url')).toBeNull();
  });
});

describe('googleSchemeDeepLink', () => {
  it('opens the conversation a Gmail link names', () => {
    expect(
      googleSchemeDeepLink(
        'googlegmail://conversation/?conversationID=thread-f:1876779786492597973%7Cmsg-f:1876779786492597973&account=alex%40corp.com',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1876779786492597973?account=alex%40corp.com',
    });
    expect(googleSchemeDeepLink('googlegmail://conversation/?conversationID=FMfcgzQXKq')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/FMfcgzQXKq',
    });
  });

  it('drops a conversation id it cannot open', () => {
    expect(googleSchemeDeepLink('googlegmail://conversation/?conversationID=../../etc')).toBeNull();
    expect(googleSchemeDeepLink('googlegmail://conversation/')).toBeNull();
  });

  it('prefills compose from the /co route, where the subject is `subject`', () => {
    // `popout=1` because only the popout compose can be filled; a link that carries a
    // recipient must not land in the box that drops it.
    expect(
      googleSchemeDeepLink(
        'googlegmail:///co?to=alex%40corp.com&cc=cc%40corp.com&bcc=bcc%40corp.com&subject=Hello&body=Body',
      ),
    ).toEqual({
      scheme: 'magimail',
      deepLink:
        'magimail://compose?to=alex%40corp.com&cc=cc%40corp.com&bcc=bcc%40corp.com&su=Hello&body=Body&popout=1',
    });
    expect(
      googleSchemeDeepLink('googlegmail:///co?to=alex%40corp.com&subject=Hello&body=Body'),
    ).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://compose?to=alex%40corp.com&su=Hello&body=Body&popout=1',
    });
    // A form with nothing in it stays in the account's view, where a blank compose belongs.
    expect(googleSchemeDeepLink('googlegmail:///co')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://compose',
    });
  });

  it('opens the inbox for a bare Gmail scheme, and drops a route it does not know', () => {
    expect(googleSchemeDeepLink('googlegmail://')).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://inbox',
    });
    expect(googleSchemeDeepLink('googlegmail://settings')).toBeNull();
  });

  it('reveals the event an eid names, whatever the path says', () => {
    expect(
      googleSchemeDeepLink('googlecalendar://event?eid=c3RhdHVzX21lZXRpbmc=_20260101T090000Z'),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=c3RhdHVzX21lZXRpbmc%3D_20260101T090000Z&action=reveal',
    });
    expect(googleSchemeDeepLink('googlecalendar://r/day/2026/11/5?eid=abc')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=abc&action=reveal',
    });
  });

  it('opens the day a view path names', () => {
    // Asserted through the round trip rather than the literal instant: the day a link names is
    // a local date, and `resolveToCalendarUrl` reads `at` back with local getters, so a UTC
    // midnight would open the day before west of UTC.
    const dayOf = (link: string) => {
      const at = new URL(link).searchParams.get('at');
      const date = new Date(at as string);
      return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    };

    for (const view of ['day', 'week', 'agenda']) {
      const linked = googleSchemeDeepLink(`googlecalendar://r/${view}/2026/11/5`);
      expect(linked).not.toBeNull();
      expect(dayOf(linked!.deepLink)).toBe('2026-11-5');
    }
    // A month and a year name their first day, which is the day the view starts on.
    expect(dayOf(googleSchemeDeepLink('googlecalendar://r/month/2026/11')!.deepLink)).toBe(
      '2026-11-1',
    );
    expect(dayOf(googleSchemeDeepLink('googlecalendar://r/year/2026')!.deepLink)).toBe('2026-1-1');
    expect(googleSchemeDeepLink('googlecalendar://r/day/2026/13/5')).toBeNull();
  });

  it("opens Google's add-to-calendar form as a prefilled create", () => {
    expect(
      googleSchemeDeepLink(
        'googlecalendar://render?action=TEMPLATE&text=Standup&dates=20260101T090000Z%2F20260101T100000Z',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink:
        'magical://create?action=TEMPLATE&text=Standup&dates=20260101T090000Z%2F20260101T100000Z',
    });
  });

  it('keeps the account a calendar link names', () => {
    expect(googleSchemeDeepLink('googlecalendar://event?eid=abc&account=alex%40corp.com')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=abc&action=reveal&account=alex%40corp.com',
    });
  });

  it('keeps the account a calendar link was made in', () => {
    // `ctok` is base64url of the address, which the eid cannot always name, so it is
    // carried onto the route that reads it.
    expect(
      googleSchemeDeepLink('googlecalendar://event?eid=abc&ctok=YWxleEBleGFtcGxlLmNvbQ'),
    ).toEqual({
      scheme: 'magical',
      deepLink: 'magical://event?eid=abc&action=reveal&ctok=YWxleEBleGFtcGxlLmNvbQ',
    });
    expect(
      googleSchemeDeepLink(
        'googlecalendar://event?eid=abc&ctok=YWxleEBleGFtcGxlLmNvbQ&account=alex%40corp.com',
      ),
    ).toEqual({
      scheme: 'magical',
      deepLink:
        'magical://event?eid=abc&action=reveal&ctok=YWxleEBleGFtcGxlLmNvbQ&account=alex%40corp.com',
    });
  });

  it('opens the app for a bare calendar scheme, and drops a route it does not know', () => {
    expect(googleSchemeDeepLink('googlecalendar://')).toEqual({
      scheme: 'magical',
      deepLink: 'magical://open',
    });
    expect(googleSchemeDeepLink('googlecalendar://settings')).toBeNull();
  });

  it('ignores every other scheme', () => {
    expect(googleSchemeDeepLink('magimail://thread/abc')).toBeNull();
    expect(googleSchemeDeepLink('https://calendar.google.com/calendar/r')).toBeNull();
    expect(googleSchemeDeepLink('not a url')).toBeNull();
  });
});

describe('shortCalendarId', () => {
  it("compacts each of Google's own domains to the one character an eid uses", () => {
    expect(shortCalendarId('example.person@gmail.com')).toBe('example.person@m');
    expect(shortCalendarId('abc123@group.calendar.google.com')).toBe('abc123@g');
    expect(shortCalendarId('en.uk#holiday@group.v.calendar.google.com')).toBe('en.uk#holiday@v');
    expect(shortCalendarId('feed1234@import.calendar.google.com')).toBe('feed1234@i');
  });

  it('leaves a custom domain whole, so a Workspace primary keeps its address', () => {
    expect(shortCalendarId('alex@example.com')).toBe('alex@example.com');
  });

  it('compares the domain without regard to case and keeps the local part verbatim', () => {
    expect(shortCalendarId('Example.Person@GMAIL.com')).toBe('Example.Person@m');
  });

  it('leaves an id with no domain alone', () => {
    expect(shortCalendarId('tasks')).toBe('tasks');
  });
});

describe('googleCalendarEventLink', () => {
  it('builds the link a phone opens the same event with', () => {
    expect(googleCalendarEventLink('abc123')).toBe('googlecalendar://event?eid=abc123');
  });

  it('encodes the padding an eid keeps', () => {
    expect(googleCalendarEventLink('a+b/c==')).toBe('googlecalendar://event?eid=a%2Bb%2Fc%3D%3D');
  });

  it('round-trips through the inbound converter, so emit and parse cannot drift', () => {
    const eid = Buffer.from('evt_20260915 me@work.com', 'utf8').toString('base64url');
    const link = googleCalendarEventLink(eid);
    expect(googleSchemeDeepLink(link as string)).toEqual({
      scheme: 'magical',
      deepLink: `magical://event?eid=${encodeURIComponent(eid)}&action=reveal`,
    });
  });

  it('gives nothing for an id that names no event', () => {
    expect(googleCalendarEventLink('')).toBeNull();
    expect(googleCalendarEventLink('   ')).toBeNull();
  });
});

describe('googleGmailConversationLink', () => {
  it('builds the link Gmail for iOS opens the conversation with', () => {
    expect(googleGmailConversationLink('thread-f:1876779786492597973', 'me@work.com')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:1876779786492597973&account=me%40work.com',
    );
  });

  it('reads the thread number out of every form a view or its page offers', () => {
    // The page's h2[data-thread-perm-id], a decimal the URL already carries, and the legacy
    // hex id Gmail's Atom feed and older permalinks use.
    expect(googleGmailConversationLink('thread-f:1876779786492597973')).toContain(
      'conversationID=thread-f:1876779786492597973',
    );
    expect(googleGmailConversationLink('1876779786492597973')).toContain(
      'conversationID=thread-f:1876779786492597973',
    );
    expect(googleGmailConversationLink('18fa24b91ac0f1')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:7030435072360689',
    );
    expect(googleGmailConversationLink('thread-a:1800000000000000')).toContain(
      'conversationID=thread-f:1800000000000000',
    );
  });

  it('reads a digit string as decimal, since that is the form Gmail permalinks use', () => {
    // Hex and decimal overlap here and give different numbers, so one reading has to win.
    // A hex id of any age carries a letter; a permalink's number does not.
    expect(googleGmailConversationLink('182390192301')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:182390192301',
    );
  });

  it('leaves the account out when there is no address to name', () => {
    expect(googleGmailConversationLink('thread-f:123456789012345')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:123456789012345',
    );
    expect(googleGmailConversationLink('thread-f:123456789012345', '  ')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:123456789012345',
    );
  });

  it('gives nothing for an id that names no number, so the caller can fall back', () => {
    // Gmail's newer opaque conversation ids are a name for the thread, not a number, and
    // iOS cannot be handed one.
    expect(googleGmailConversationLink('FMfcgzGxT123456789', 'me@work.com')).toBeNull();
    expect(googleGmailConversationLink('')).toBeNull();
    expect(googleGmailConversationLink('not-a-thread')).toBeNull();
  });

  it('round-trips through the inbound converter with the thread and account intact', () => {
    const link = googleGmailConversationLink('thread-f:1876779786492597973', 'me@work.com');
    expect(googleSchemeDeepLink(link as string)).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1876779786492597973?account=me%40work.com',
    });
  });
});

describe('magimailThreadLink', () => {
  it('builds the link that opens the thread in Magimail', () => {
    expect(magimailThreadLink('thread-f:1876779786492597973', 'me@work.com')).toBe(
      'magimail://thread/thread-f:1876779786492597973?account=me%40work.com',
    );
  });

  it('passes an opaque id through, which the shared form cannot use', () => {
    // Magimail turns the id into Gmail's own route, which understands every spelling, so
    // its own link is not narrowed the way the form iOS opens has to be.
    expect(magimailThreadLink('FMfcgzGxT123456789')).toBe('magimail://thread/FMfcgzGxT123456789');
  });

  it('leaves the account out when there is no address to name', () => {
    expect(magimailThreadLink('thread-f:123', '  ')).toBe('magimail://thread/thread-f:123');
  });

  it('gives nothing for an id that is not a thread', () => {
    expect(magimailThreadLink('')).toBeNull();
    expect(magimailThreadLink('not-a-thread')).toBeNull();
  });
});

describe('shortCalendarId', () => {
  it("compacts each of Google's own domains to the one character an eid uses", () => {
    expect(shortCalendarId('example.person@gmail.com')).toBe('example.person@m');
    expect(shortCalendarId('abc123@group.calendar.google.com')).toBe('abc123@g');
    expect(shortCalendarId('en.uk#holiday@group.v.calendar.google.com')).toBe('en.uk#holiday@v');
    expect(shortCalendarId('feed1234@import.calendar.google.com')).toBe('feed1234@i');
  });

  it('leaves a custom domain whole, so a Workspace primary keeps its address', () => {
    expect(shortCalendarId('alex@example.com')).toBe('alex@example.com');
  });

  it('compares the domain without regard to case and keeps the local part verbatim', () => {
    expect(shortCalendarId('Example.Person@GMAIL.com')).toBe('Example.Person@m');
  });

  it('leaves an id with no domain alone', () => {
    expect(shortCalendarId('tasks')).toBe('tasks');
  });
});

describe('googleCalendarEventLink', () => {
  it('builds the link a phone opens the same event with', () => {
    expect(googleCalendarEventLink('abc123')).toBe('googlecalendar://event?eid=abc123');
  });

  it('encodes the padding an eid keeps', () => {
    expect(googleCalendarEventLink('a+b/c==')).toBe('googlecalendar://event?eid=a%2Bb%2Fc%3D%3D');
  });

  it('round-trips through the inbound converter, so emit and parse cannot drift', () => {
    const eid = Buffer.from('evt_20260915 me@work.com', 'utf8').toString('base64url');
    const link = googleCalendarEventLink(eid);
    expect(googleSchemeDeepLink(link as string)).toEqual({
      scheme: 'magical',
      deepLink: `magical://event?eid=${encodeURIComponent(eid)}&action=reveal`,
    });
  });

  it('gives nothing for an id that names no event', () => {
    expect(googleCalendarEventLink('')).toBeNull();
    expect(googleCalendarEventLink('   ')).toBeNull();
  });
});

describe('googleGmailConversationLink', () => {
  it('builds the link Gmail for iOS opens the conversation with', () => {
    expect(googleGmailConversationLink('thread-f:1876779786492597973', 'me@work.com')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:1876779786492597973&account=me%40work.com',
    );
  });

  it('reads the thread number out of every form a view or its page offers', () => {
    // The page's h2[data-thread-perm-id], a decimal the URL already carries, and the legacy
    // hex id Gmail's Atom feed and older permalinks use.
    expect(googleGmailConversationLink('thread-f:1876779786492597973')).toContain(
      'conversationID=thread-f:1876779786492597973',
    );
    expect(googleGmailConversationLink('1876779786492597973')).toContain(
      'conversationID=thread-f:1876779786492597973',
    );
    expect(googleGmailConversationLink('18fa24b91ac0f1')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:7030435072360689',
    );
    expect(googleGmailConversationLink('thread-a:1800000000000000')).toContain(
      'conversationID=thread-f:1800000000000000',
    );
  });

  it('reads a digit string as decimal, since that is the form Gmail permalinks use', () => {
    // Hex and decimal overlap here and give different numbers, so one reading has to win.
    // A hex id of any age carries a letter; a permalink's number does not.
    expect(googleGmailConversationLink('182390192301')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:182390192301',
    );
  });

  it('leaves the account out when there is no address to name', () => {
    expect(googleGmailConversationLink('thread-f:123456789012345')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:123456789012345',
    );
    expect(googleGmailConversationLink('thread-f:123456789012345', '  ')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:123456789012345',
    );
  });

  it('gives nothing for an id that names no number, so the caller can fall back', () => {
    // Gmail's newer opaque conversation ids are a name for the thread, not a number, and
    // iOS cannot be handed one.
    expect(googleGmailConversationLink('FMfcgzGxT123456789', 'me@work.com')).toBeNull();
    expect(googleGmailConversationLink('')).toBeNull();
    expect(googleGmailConversationLink('not-a-thread')).toBeNull();
  });

  it('round-trips through the inbound converter with the thread and account intact', () => {
    const link = googleGmailConversationLink('thread-f:1876779786492597973', 'me@work.com');
    expect(googleSchemeDeepLink(link as string)).toEqual({
      scheme: 'magimail',
      deepLink: 'magimail://thread/thread-f:1876779786492597973?account=me%40work.com',
    });
  });
});

describe('magimailThreadLink', () => {
  it('builds the link that opens the thread in Magimail', () => {
    expect(magimailThreadLink('thread-f:1876779786492597973', 'me@work.com')).toBe(
      'magimail://thread/thread-f:1876779786492597973?account=me%40work.com',
    );
  });

  it('passes an opaque id through, which the shared form cannot use', () => {
    // Magimail turns the id into Gmail's own route, which understands every spelling, so
    // its own link is not narrowed the way the form iOS opens has to be.
    expect(magimailThreadLink('FMfcgzGxT123456789')).toBe('magimail://thread/FMfcgzGxT123456789');
  });

  it('leaves the account out when there is no address to name', () => {
    expect(magimailThreadLink('thread-f:123', '  ')).toBe('magimail://thread/thread-f:123');
  });

  it('gives nothing for an id that is not a thread', () => {
    expect(magimailThreadLink('')).toBeNull();
    expect(magimailThreadLink('not-a-thread')).toBeNull();
  });
});
