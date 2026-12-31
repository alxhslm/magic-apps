import {
  DEFAULT_SETTINGS,
  type AppSettings,
} from '../../src/main/owners/settings/settings-store.js';
import type { AccountsSettingsStore } from '../../src/main/windows/accounts-manager.js';

/**
 * An in-memory `AccountsSettingsStore`, so no test touches the settings file.
 *
 * Starts from the factory defaults, which is what the real store returns when
 * `settings.json` is absent, so a test sees the same values a fresh install does.
 */
export function makeFakeSettingsStore(
  overrides: Partial<AppSettings> = {},
): AccountsSettingsStore & { data: AppSettings } {
  const data: AppSettings = structuredClone({ ...DEFAULT_SETTINGS, ...overrides });
  return {
    data,
    loadSettings: () => structuredClone(data),
    // The real store splits dotted keys into a nested write; mirror that, so a
    // dotted key against the fake lands where the app would read it back from.
    saveSetting: (key, value) => {
      const parts = key.split('.');
      if (parts.length === 2) {
        const group = (data as unknown as Record<string, Record<string, unknown>>)[parts[0]];
        if (group) group[parts[1]] = value;
      } else {
        (data as unknown as Record<string, unknown>)[key] = value;
      }
      return structuredClone(data);
    },
  };
}
