import { describe, it, expect } from 'vitest';
import { isCustomGSuiteAddOnFrame } from '../src/workspace-add-ons.js';

describe('isCustomGSuiteAddOnFrame', () => {
  it('matches the Marketplace add-on wrapper', () => {
    expect(
      isCustomGSuiteAddOnFrame(
        'https://addons.gsuite.google.com/u/0/client?origin=https%3A%2F%2Fcalendar.google.com',
      ),
    ).toBe(true);
    expect(isCustomGSuiteAddOnFrame('https://addons.google.com/u/0/client')).toBe(true);
  });

  it('does not match Google companion apps', () => {
    expect(isCustomGSuiteAddOnFrame('https://keep.google.com/u/0/companion')).toBe(false);
    expect(isCustomGSuiteAddOnFrame('https://contacts.google.com/widget/companion')).toBe(false);
    expect(isCustomGSuiteAddOnFrame('https://www.google.com/maps/companion/')).toBe(false);
    expect(isCustomGSuiteAddOnFrame('https://tasks.google.com/embed/')).toBe(false);
  });

  it('does not match ordinary web pages or malformed URLs', () => {
    expect(isCustomGSuiteAddOnFrame('https://calendar.google.com/calendar/u/0/r')).toBe(false);
    expect(isCustomGSuiteAddOnFrame('https://example.com/addon')).toBe(false);
    expect(isCustomGSuiteAddOnFrame('about:blank')).toBe(false);
    expect(isCustomGSuiteAddOnFrame('not a url')).toBe(false);
  });
});
