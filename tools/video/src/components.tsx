import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { fontDisplay, fontMono, gilt, mist, paper, stageStyle } from './theme';

/**
 * The site's eyebrow: uppercase mono, wide tracking, gilt, with the short rule
 * that sits before it in site.css.
 */
export const Eyebrow: React.FC<{ children: React.ReactNode; colour?: string }> = ({
  children,
  colour = gilt,
}) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      gap: 12,
      fontFamily: fontMono,
      fontSize: 21,
      letterSpacing: '0.16em',
      textTransform: 'uppercase',
      color: colour,
    }}
  >
    <span style={{ width: 28, height: 1, background: colour, opacity: 0.7 }} />
    {children}
  </div>
);

export const Headline: React.FC<{ children: React.ReactNode; size?: number; colour?: string }> = ({
  children,
  size = 54,
  colour = paper,
}) => (
  <div
    style={{
      fontFamily: fontDisplay,
      fontSize: size,
      fontWeight: 600,
      lineHeight: 1.08,
      letterSpacing: '-0.025em',
      color: colour,
      textWrap: 'balance',
    }}
  >
    {children}
  </div>
);

/** Caption block under a panel: eyebrow then headline, both left-aligned to the panel. */
export const Caption: React.FC<{
  eyebrow: string;
  children: React.ReactNode;
  delay?: number;
  align?: 'flex-start' | 'center';
  icon?: string;
}> = ({ eyebrow, children, delay = 6, align = 'center', icon }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [delay, delay + 10], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const rise = interpolate(frame, [delay, delay + 10], [10, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <div
      style={{
        opacity,
        transform: `translateY(${rise}px)`,
        display: 'flex',
        flexDirection: 'column',
        alignItems: align,
        gap: 16,
      }}
    >
      <Eyebrow>{eyebrow}</Eyebrow>
      <Headline>{children}</Headline>
    </div>
  );
};

/** A scene fills the stage, centres its subject, and eases the subject in. */
export const Scene: React.FC<{
  children: React.ReactNode;
  gap?: number;
  style?: React.CSSProperties;
}> = ({ children, gap = 46, style }) => (
  <AbsoluteFill
    style={{
      ...stageStyle,
      ...style,
      flexDirection: 'column',
      justifyContent: 'center',
      alignItems: 'center',
      gap,
    }}
  >
    {children}
  </AbsoluteFill>
);

/** Panels ease in rather than appearing, which is the whole difference on screen. */
export const Panel: React.FC<{
  children: React.ReactNode;
  width?: number;
  height?: number;
  delay?: number;
}> = ({ children, width, height, delay = 0 }) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [delay, delay + 12], [0.985, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const opacity = interpolate(frame, [delay, delay + 8], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return <div style={{ transform: `scale(${scale})`, opacity, width, height }}>{children}</div>;
};

export const Mist: React.FC<{ children: React.ReactNode; size?: number }> = ({
  children,
  size = 30,
}) => (
  <div style={{ fontFamily: fontDisplay, fontSize: size, color: mist, letterSpacing: '-0.01em' }}>
    {children}
  </div>
);

/**
 * Gilt dust, not a snow globe. Fixed positions and a slow sine so a sparkle
 * brightens over about a second and a half: fast blinking reads as a template.
 * Only the bookends use it, because the hat and envelope already carry their own.
 */
const SPARKLES = [
  { x: 14, y: 30, r: 2.2, phase: 0.4, speed: 0.021 },
  { x: 22, y: 62, r: 1.6, phase: 2.1, speed: 0.017 },
  { x: 31, y: 22, r: 1.4, phase: 4.3, speed: 0.024 },
  { x: 44, y: 74, r: 2.0, phase: 1.2, speed: 0.019 },
  { x: 57, y: 18, r: 1.5, phase: 3.4, speed: 0.022 },
  { x: 66, y: 66, r: 2.4, phase: 5.1, speed: 0.016 },
  { x: 74, y: 34, r: 1.7, phase: 0.9, speed: 0.023 },
  { x: 83, y: 58, r: 1.3, phase: 2.8, speed: 0.018 },
  { x: 88, y: 26, r: 2.0, phase: 4.9, speed: 0.02 },
  { x: 9, y: 48, r: 1.4, phase: 1.7, speed: 0.025 },
];

export const Sparkles: React.FC = () => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ pointerEvents: 'none' }}>
      {SPARKLES.map((s, i) => {
        const wave = Math.sin(frame * s.speed + s.phase);
        const lift = (wave + 1) / 2;
        return (
          <div
            key={i}
            style={{
              position: 'absolute',
              left: `${s.x}%`,
              top: `${s.y}%`,
              width: s.r * 2,
              height: s.r * 2,
              borderRadius: '50%',
              background: gilt,
              opacity: 0.12 + 0.42 * lift * lift,
              transform: `scale(${0.75 + 0.55 * lift})`,
            }}
          />
        );
      })}
    </AbsoluteFill>
  );
};
