/**
 * Tokens lifted from website/src/assets/site.css, so the clip reads as part of
 * the site: the same darkened-stage indigo, the same warm off-white, and gilt as
 * the only bold accent. Type is Apple's own, as it is there.
 */

export const ink = '#0b0918';
export const inkRaised = '#100c26';
export const velvet = '#191447';
export const velvetLit = '#362f78';
export const gilt = '#f5c24c';
export const giltBright = '#ffe9a8';
export const paper = '#f4f1ea';
export const mist = '#b3accd';
export const mistDim = '#8b84a9';
export const hairline = 'rgba(244, 241, 234, 0.10)';

export const fontDisplay =
  '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", sans-serif';
export const fontMono = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';

/** The site's stage: indigo velvet with one soft spotlight behind the subject. */
export const stageStyle: React.CSSProperties = {
  backgroundColor: ink,
  backgroundImage: `radial-gradient(ellipse 1100px 780px at 50% 38%, ${velvetLit}80, ${ink}00 70%)`,
};

/** A rendered panel sitting on the stage, with the site's hairline and radius. */
export const panelStyle: React.CSSProperties = {
  borderRadius: 20,
  border: `1px solid ${hairline}`,
  boxShadow: '0 44px 90px rgba(0, 0, 0, 0.55), 0 4px 14px rgba(0, 0, 0, 0.35)',
  overflow: 'hidden',
};
