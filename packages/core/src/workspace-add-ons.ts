/**
 * Whether a child frame is a custom Google Workspace Marketplace add-on.
 *
 * Marketplace add-ons run inside a Google-hosted wrapper, but the app inside paints its own UI.
 * Inverting that frame for dark mode turns its brand chrome into a light banner and restores its
 * image-based cards to white, so both apps leave these frames as their authors rendered them.
 *
 * The wrapper is the stable thing to match: the add-on vendor's own host is not the frame's URL.
 */
const CUSTOM_GSUITE_ADD_ON_HOSTS = new Set(['addons.gsuite.google.com', 'addons.google.com']);

export function isCustomGSuiteAddOnFrame(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      CUSTOM_GSUITE_ADD_ON_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}
