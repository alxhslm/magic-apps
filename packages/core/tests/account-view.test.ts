import { describe, it, expect } from 'vitest';
import { InjectedCss, type StylableView } from '../src/account-view.js';

/**
 * The stylesheet tracker's one job is owning the `insertCSS` key per view, so
 * its tests hold the real key bookkeeping against a stand-in view rather than
 * a renderer per case: what it asks of a view is exactly the three members
 * `StylableView` names.
 */
function makeView() {
  const inserted: string[] = [];
  const removed: string[] = [];
  let insertCount = 0;
  const view: StylableView = {
    webContents: {
      isDestroyed: () => false,
      insertCSS: async (css: string) => {
        const key = `key-${++insertCount}`;
        inserted.push(css);
        return key;
      },
      removeInsertedCSS: async (key: string) => {
        removed.push(key);
      },
    },
  };
  return { view, inserted, removed };
}

describe('InjectedCss', () => {
  it('replaces the previous sheet rather than stacking a second', async () => {
    const { view, inserted, removed } = makeView();
    const styles = new InjectedCss();

    expect(await styles.inject(view, 'a {}')).toBe(true);
    expect(await styles.inject(view, 'b {}')).toBe(true);

    // Both sheets were inserted, and the first key was taken out before the
    // second sheet landed; the second stays live.
    expect(inserted).toEqual(['a {}', 'b {}']);
    expect(removed).toEqual(['key-1']);
  });

  it('drops the current key on dispose', async () => {
    const { view, removed } = makeView();
    const styles = new InjectedCss();

    await styles.inject(view, 'a {}');
    styles.dispose(view);
    // A later inject sees no key left to replace, so nothing is removed: the
    // disposed key did not survive into the next sheet.
    await styles.inject(view, 'b {}');

    expect(removed).toEqual([]);
  });

  it('reports a failed insert so a caller can skip dependent work', async () => {
    const failing: StylableView = {
      webContents: {
        isDestroyed: () => false,
        insertCSS: async () => {
          throw new Error('the page navigated away mid-inject');
        },
        removeInsertedCSS: async () => {},
      },
    };
    const styles = new InjectedCss();

    expect(await styles.inject(failing, 'a {}')).toBe(false);
  });

  it('does not insert into a destroyed view', async () => {
    const dead: StylableView = {
      webContents: {
        isDestroyed: () => true,
        insertCSS: async (css: string) => css,
        removeInsertedCSS: async () => {},
      },
    };
    const styles = new InjectedCss();

    expect(await styles.inject(dead, 'a {}')).toBe(false);
  });
});
