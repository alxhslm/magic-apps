import { DEFAULT_SETTINGS, type AppSettings } from '../../src/settings-store.js';
import type { AccountsSettingsStore } from '../../src/accounts-manager.js';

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
    saveSetting: (key, value) => {
      (data as unknown as Record<string, unknown>)[key] = value;
      return structuredClone(data);
    },
  };
}
