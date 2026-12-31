import type { WebContents } from 'electron';
import { composeGmailCss } from '../../lib/css.js';

/**
 * Injects Gmail custom CSS into the given WebContents
 */
export async function injectGmailStyles(
  webContents: WebContents,
  options?: {
    darkMode?: boolean;
    hideAds?: boolean;
    hideSidebar?: boolean;
  },
): Promise<void> {
  const css = composeGmailCss(options);
  // Update style in place (atomic textContent swap — no frame without styles)
  await webContents.executeJavaScript(
    `(()=>{` +
      `let s=document.getElementById('magimail-injected-styles');` +
      `if(!s){s=document.createElement('style');s.id='magimail-injected-styles';document.head.appendChild(s);}` +
      `s.textContent=${JSON.stringify(css)};` +
      `})()`,
  );
}
