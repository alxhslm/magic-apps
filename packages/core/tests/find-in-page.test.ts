import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FindInPageController, getFindInPageHtml } from '../src/find-in-page.js';
import { createUiStringTemplate, type UiTemplateReader } from '../src/ui-strings.js';

/** Returns the key, so a test can see which catalogue entries the view asks for. */
const t: UiTemplateReader = (key) => key;

type TestListener = (...args: unknown[]) => void;

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./stubs.js');
  return makeElectronStub();
});

const { BaseWindow, WebContentsView } = await import('electron');
const { makeWebContentsStub } = await import('./stubs.js');
import type { ViewStub, WindowStub } from './stubs.js';

/** Every view the controller has constructed, in order. */
function constructedViews(): ViewStub[] {
  return (WebContentsView as unknown as { __all: ViewStub[] }).__all;
}

describe('FindInPageController', () => {
  let mockWindow: WindowStub;
  let mockTargetWebContents: ReturnType<typeof makeWebContentsStub>;
  let getTarget: () => ReturnType<typeof makeWebContentsStub>;
  let controller: FindInPageController;

  beforeEach(() => {
    constructedViews().length = 0;

    mockTargetWebContents = makeWebContentsStub({
      overrides: { findInPage: vi.fn(() => 1) },
    });
    getTarget = () => mockTargetWebContents;

    mockWindow = new BaseWindow() as unknown as WindowStub;
    mockWindow.contentView.children.length = 0;

    controller = new FindInPageController(
      mockWindow as unknown as import('electron').BaseWindow,
      getTarget as unknown as () => import('electron').WebContents | null,
      t,
    );
  });

  it('renders valid find in page HTML with input and controls', () => {
    const html = getFindInPageHtml(t);
    expect(html).toContain('find-input');
    expect(html).toContain('find-counter');
    expect(html).toContain('btn-prev');
    expect(html).toContain('btn-next');
    expect(html).toContain('btn-close');
  });

  it('asks the catalogue for the labels the view renders', () => {
    const html = getFindInPageHtml(t);
    expect(html).toContain('placeholder="find.placeholder"');
    expect(html).toContain('title="find.previous"');
    expect(html).toContain('title="find.next"');
    expect(html).toContain('title="find.close"');
    expect(html).toContain('"find.counter"');
  });

  it('keeps the counter placeholders for the view to fill', () => {
    const template = createUiStringTemplate({
      version: 1,
      strings: {
        'find.placeholder': { en: 'Find in page' },
        'find.previous': { en: 'Previous match' },
        'find.next': { en: 'Next match' },
        'find.close': { en: 'Close find bar' },
        'find.counter': { en: '{current} of {total}' },
      },
    });
    const html = getFindInPageHtml(template);
    expect(html).toContain('"{current} of {total}"');
  });

  it('is initially hidden', () => {
    expect(controller.isVisible()).toBe(false);
    expect(mockWindow.contentView.children.length).toBe(0);
  });

  it('shows and attaches the view when show() is called', () => {
    controller.show();
    expect(controller.isVisible()).toBe(true);
    expect(mockWindow.contentView.children.length).toBe(1);
    const view = constructedViews()[0];
    expect(view.setBackgroundColor).toHaveBeenCalledWith('rgba(0, 0, 0, 0)');
    expect(view.setBounds).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 330,
        height: 44,
        y: 58,
      }),
    );
  });

  it('toggles visibility correctly', () => {
    controller.toggle();
    expect(controller.isVisible()).toBe(true);
    controller.toggle();
    expect(controller.isVisible()).toBe(false);
    expect(mockWindow.contentView.children.length).toBe(0);
  });

  it('stops findInPage and restores focus on hide()', () => {
    controller.show();
    controller.hide();
    expect(mockTargetWebContents.stopFindInPage).toHaveBeenCalledWith('clearSelection');
    expect(mockTargetWebContents.focus).toHaveBeenCalled();
    expect(controller.isVisible()).toBe(false);
  });

  it('hides when close event is received from view', () => {
    controller.show();
    expect(controller.isVisible()).toBe(true);
    const view = constructedViews()[0];
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'close' }),
    );
    expect(controller.isVisible()).toBe(false);
    expect(mockTargetWebContents.stopFindInPage).toHaveBeenCalledWith('clearSelection');
  });

  it('forwards query to target webContents', () => {
    controller.show();
    const view = constructedViews()[0];
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'query', query: 'needle' }),
    );

    expect(mockTargetWebContents.findInPage).toHaveBeenCalledWith('needle', {
      forward: true,
    });
  });

  it('clears selection when query is cleared', () => {
    controller.show();
    const view = constructedViews()[0];
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'query', query: 'needle' }),
    );
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'query', query: '' }),
    );

    expect(mockTargetWebContents.stopFindInPage).toHaveBeenCalledWith('clearSelection');
    expect(view.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('window.__setMatches(0, 0, true)'),
    );
  });

  it('advances next and previous', () => {
    controller.show();
    const view = constructedViews()[0];
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'query', query: 'needle' }),
    );

    controller.findNext();
    expect(mockTargetWebContents.findInPage).toHaveBeenCalledWith('needle', {
      forward: true,
      findNext: true,
    });

    controller.findPrevious();
    expect(mockTargetWebContents.findInPage).toHaveBeenCalledWith('needle', {
      forward: false,
      findNext: true,
    });
  });

  it('updates match counter from target found-in-page event', () => {
    controller.show();
    const view = constructedViews()[0];
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'query', query: 'needle' }),
    );

    mockTargetWebContents._trigger(
      'found-in-page',
      {},
      {
        requestId: 1,
        activeMatchOrdinal: 2,
        matches: 5,
      },
    );

    expect(view.webContents.executeJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('window.__setMatches(2, 5, false)'),
    );
  });

  it('updates position when window resizes', () => {
    controller.show();
    const view = constructedViews()[0];
    view.setBounds.mockClear();

    mockWindow.getContentBounds.mockReturnValue({ x: 0, y: 0, width: 1400, height: 900 });
    mockWindow._trigger('resize');

    expect(view.setBounds).toHaveBeenCalledWith(
      expect.objectContaining({
        x: 1400 - 330 - 16,
        y: 58,
        width: 330,
        height: 44,
      }),
    );
  });

  it('handles target switching cleanly', () => {
    controller.show();
    const oldTarget = mockTargetWebContents;
    const newListeners: Record<string, TestListener[]> = {};
    const newTarget = {
      isDestroyed: vi.fn().mockReturnValue(false),
      findInPage: vi.fn(),
      stopFindInPage: vi.fn(),
      focus: vi.fn(),
      on: vi.fn((event: string, handler: TestListener) => {
        newListeners[event] = newListeners[event] || [];
        newListeners[event].push(handler);
      }),
      removeListener: vi.fn(),
    };

    const view = constructedViews()[0];
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'query', query: 'test' }),
    );

    controller.updateTarget(newTarget as unknown as import('electron').WebContents);
    expect(oldTarget.removeListener).toHaveBeenCalled();
    expect(oldTarget.stopFindInPage).toHaveBeenCalledWith('clearSelection');
    expect(newTarget.findInPage).toHaveBeenCalledWith('test', {
      forward: true,
    });
  });

  it('suppresses target input events while find input is focused', () => {
    controller.show();
    const preventDefault = vi.fn();
    mockTargetWebContents._trigger(
      'before-input-event',
      { preventDefault },
      { type: 'keyDown', key: 'e' },
    );
    expect(preventDefault).toHaveBeenCalled();

    const view = constructedViews()[0];
    expect(view.webContents.focus).toHaveBeenCalled();
  });

  it('allows target input events after blur and closes on Escape', () => {
    controller.show();
    const view = constructedViews()[0];

    // Simulate input blur
    view.webContents._trigger(
      'page-title-updated',
      { preventDefault: vi.fn() },
      JSON.stringify({ type: 'blur' }),
    );

    const normalPreventDefault = vi.fn();
    mockTargetWebContents._trigger(
      'before-input-event',
      { preventDefault: normalPreventDefault },
      { type: 'keyDown', key: 'e' },
    );
    expect(normalPreventDefault).not.toHaveBeenCalled();

    // Escape closes the find bar
    const escapePreventDefault = vi.fn();
    mockTargetWebContents._trigger(
      'before-input-event',
      { preventDefault: escapePreventDefault },
      { type: 'keyDown', key: 'Escape' },
    );
    expect(escapePreventDefault).toHaveBeenCalled();
    expect(controller.isVisible()).toBe(false);
  });

  it('ignores the destroyed window when destroying after close', () => {
    controller.show();
    const view = constructedViews()[0];
    (
      mockWindow as unknown as { isDestroyed: ReturnType<typeof vi.fn> }
    ).isDestroyed.mockReturnValue(true);
    Object.defineProperty(mockWindow, 'contentView', {
      configurable: true,
      get() {
        throw new Error('Object has been destroyed');
      },
    });

    expect(() => controller.destroy()).not.toThrow();
    expect(view.webContents.close).toHaveBeenCalled();
  });

  it('destroys all resources on destroy()', () => {
    controller.show();
    const view = constructedViews()[0];

    controller.destroy();
    expect(mockWindow.removeListener).toHaveBeenCalled();
    expect(mockTargetWebContents.removeListener).toHaveBeenCalled();
    expect(view.webContents.close).toHaveBeenCalled();
  });
});
