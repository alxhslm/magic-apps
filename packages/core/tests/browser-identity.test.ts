import { describe, it, expect, vi } from 'vitest';
import {
  chromeBrands,
  chromeFullVersionBrands,
  serialiseBrands,
  applyMainWorldIdentity,
} from '../src/browser-identity.js';
import {
  NO_CHROMIUM_VERSION,
  CHROME_FULL_VERSION,
  CHROME_USER_AGENT,
  CHROME_MAJOR_VERSION,
} from '../src/constants.js';

/**
 * A fixture, not a copy of the installed Electron. Nothing asserts that it
 * matches a real build, so bumping Electron cannot fail the suite; it only gives
 * the tests below realistic numbers. The derivation is what `Chromium version`
 * checks.
 */
vi.hoisted(() => {
  (process.versions as unknown as Record<string, string>).chrome = '156.0.8078.114';
});

/**
 * Re-imports the constants as if the process were running the given Chromium, so
 * the derivation can be exercised without an Electron binary to spawn.
 */
async function asChromium<T>(version: string | undefined, read: () => Promise<T>): Promise<T> {
  const versions = process.versions as unknown as Record<string, string | undefined>;
  const saved = versions.chrome;
  if (version === undefined) delete versions.chrome;
  else versions.chrome = version;

  try {
    vi.resetModules();
    return await read();
  } finally {
    if (saved === undefined) delete versions.chrome;
    else versions.chrome = saved;
  }
}

describe('Chromium version', () => {
  it('takes the version from the Chromium the process is running', async () => {
    const constants = await asChromium('140.0.7339.82', () => import('../src/constants.js'));

    expect(constants.CHROME_FULL_VERSION).toBe('140.0.7339.82');
    expect(constants.CHROME_MAJOR_VERSION).toBe('140');
    expect(constants.CHROME_USER_AGENT).toContain('Chrome/140.0.0.0');
  });

  it('carries the derived version into the full-version header list', async () => {
    const identity = await asChromium('140.0.7339.82', () => import('../src/browser-identity.js'));

    expect(identity.chromeFullVersionBrands()).toContainEqual({
      brand: 'Google Chrome',
      version: '140.0.7339.82',
    });
  });

  it('stands in a placeholder where there is no Chromium to read', async () => {
    const constants = await asChromium(undefined, () => import('../src/constants.js'));

    expect(constants.CHROME_FULL_VERSION).toBe(NO_CHROMIUM_VERSION);
  });

  it('states the same major in the User-Agent as the version it derived', () => {
    expect(CHROME_USER_AGENT).toContain(`Chrome/${CHROME_MAJOR_VERSION}.0.0.0`);
  });
});

describe('brand lists', () => {
  it('claims Google Chrome as well as Chromium, at the running version', () => {
    const brands = chromeBrands();
    expect(brands).toContainEqual({ brand: 'Chromium', version: CHROME_MAJOR_VERSION });
    expect(brands).toContainEqual({ brand: 'Google Chrome', version: CHROME_MAJOR_VERSION });
  });

  it('states four-part versions in the full list and majors in the short one', () => {
    expect(chromeFullVersionBrands()).toContainEqual({
      brand: 'Google Chrome',
      version: CHROME_FULL_VERSION,
    });
    expect(chromeBrands().every((b) => !b.version.includes('.'))).toBe(true);
  });

  it('agrees between the two lists on which brands exist and in what order', () => {
    // Headers carry one list and the page's `userAgentData` the other, so a
    // divergence here is one Google can see.
    expect(chromeFullVersionBrands().map((b) => b.brand)).toEqual(
      chromeBrands().map((b) => b.brand),
    );
  });

  it('carries a GREASE entry, so nothing reads the list positionally', () => {
    expect(chromeBrands().length).toBe(3);
    expect(chromeBrands()[0].brand).not.toMatch(/Chrom/);
  });

  it('serialises to the structured-header form the hints use', () => {
    expect(serialiseBrands([{ brand: 'Chromium', version: '152' }])).toBe('"Chromium";v="152"');
    expect(serialiseBrands(chromeBrands())).toContain(
      `"Google Chrome";v="${CHROME_MAJOR_VERSION}"`,
    );
  });
});

describe('applyMainWorldIdentity', () => {
  it('is serialisable — it closes over nothing outside its arguments', () => {
    // executeInMainWorld ships the source to the page, so a module-level
    // reference would be undefined by the time it runs.
    const source = applyMainWorldIdentity.toString();
    expect(source).not.toMatch(/\bCHROME_(FULL|MAJOR)_VERSION\b|\bGOOGLE_CHROME_BRAND\b/);
    expect(source).not.toMatch(/\bimport\b|\brequire\(/);
  });
});
