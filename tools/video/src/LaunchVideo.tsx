import React from 'react';
import {
  AbsoluteFill,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { Caption, Eyebrow, Headline, Panel, Scene, Sparkles } from './components';
import { fontDisplay, fontMono, giltBright, mistDim, paper, stageStyle } from './theme';

const FPS = 30;

/**
 * First pass over what has been shot: one real recording (quick compose) and the
 * marketing site's own renders, which carry invented fixtures and are sharper
 * than a screen grab. The account-switch recording is not in it yet because the
 * window is on another Space and the clicks did not land.
 */
const TITLE = { from: 0, duration: 36 };
const COMPOSE = { from: 36, duration: 264 };
const ACCOUNTS = { from: 300, duration: 180 };
const POPOVER = { from: 480, duration: 150 };
const WIDGETS = { from: 630, duration: 105 };
const END = { from: 735, duration: 105 };

export const DURATION = 840;

const frameStyle: React.CSSProperties = {
  width: '100%',
  height: '100%',
  borderRadius: 20,
  border: '1px solid rgba(244, 241, 234, 0.10)',
  overflow: 'hidden',
  boxShadow: '0 44px 90px rgba(0, 0, 0, 0.55), 0 4px 14px rgba(0, 0, 0, 0.35)',
  background: '#000',
};

/** A still that drifts very slightly, so a held panel is not a dead frame. */
const Drift: React.FC<{ src: string; from?: number; to?: number }> = ({
  src,
  from = 1,
  to = 1.035,
}) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const scale = interpolate(frame, [0, durationInFrames], [from, to], {
    extrapolateRight: 'clamp',
  });
  return (
    <div style={{ ...frameStyle, background: 'transparent' }}>
      <Img
        src={staticFile(src)}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          transform: `scale(${scale})`,
        }}
      />
    </div>
  );
};

const TitleScene: React.FC = () => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 7, 29, 36], [0, 1, 1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <Scene style={{ opacity }}>
      <Sparkles />
      <Img src={staticFile('media/hero-art.svg')} style={{ width: 240, display: 'block' }} />
      <Eyebrow>Magimail</Eyebrow>
      <Headline size={96}>Gmail, as a Mac app.</Headline>
    </Scene>
  );
};

const ComposeScene: React.FC = () => (
  <Scene gap={40}>
    <Panel width={1150} height={520}>
      <div style={frameStyle}>
        <OffthreadVideo
          src={staticFile('media/beat2-crop.mp4')}
          startFrom={Math.round(8.5 * FPS)}
          muted
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      </div>
    </Panel>
    <Caption eyebrow="⌥⌘C">Write a mail from anywhere.</Caption>
  </Scene>
);

const AccountsScene: React.FC = () => (
  <Scene gap={40}>
    <Panel width={1150} height={754}>
      <Drift src="media/shot-window-light.webp" to={1.03} />
    </Panel>
    <Caption eyebrow="Every account">One window. No signing out.</Caption>
  </Scene>
);

const PopoverScene: React.FC = () => (
  <Scene gap={40}>
    <Panel width={452} height={614}>
      <Drift src="media/shot-popover.webp" to={1.02} />
    </Panel>
    <Caption eyebrow="Menu bar">Codes, ready to copy.</Caption>
  </Scene>
);

const WidgetsScene: React.FC = () => (
  <Scene gap={34}>
    <Panel width={700} height={538}>
      <Drift src="media/shot-widgets.webp" to={1.025} />
    </Panel>
    <Caption eyebrow="Desktop">Unread, without opening anything.</Caption>
  </Scene>
);

const EndScene: React.FC = () => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 12], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const rise = interpolate(frame, [0, 14], [14, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <AbsoluteFill
      style={{
        ...stageStyle,
        justifyContent: 'center',
        alignItems: 'center',
        opacity,
        transform: `translateY(${rise}px)`,
      }}
    >
      <Sparkles />
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 24 }}>
        <Img src={staticFile('media/hero-art.svg')} style={{ width: 190, display: 'block' }} />
        <Eyebrow>Magimail</Eyebrow>
        <div
          style={{
            fontFamily: fontDisplay,
            fontSize: 104,
            fontWeight: 600,
            letterSpacing: '-0.025em',
            color: paper,
          }}
        >
          Tame your inbox with a little sorcery.
        </div>
        <div
          style={{
            marginTop: 18,
            fontFamily: fontMono,
            fontSize: 34,
            color: giltBright,
            background: 'rgba(245, 194, 76, 0.08)',
            borderRadius: 6,
            padding: '14px 22px',
          }}
        >
          brew install --cask magimail
        </div>
        <div
          style={{ fontFamily: fontMono, fontSize: 24, letterSpacing: '0.14em', color: mistDim }}
        >
          MACMAGIC.APP
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const LaunchVideo: React.FC = () => (
  <AbsoluteFill style={{ backgroundColor: '#0b0918' }}>
    <Sequence from={TITLE.from} durationInFrames={TITLE.duration} name="Title">
      <TitleScene />
    </Sequence>
    <Sequence from={COMPOSE.from} durationInFrames={COMPOSE.duration} name="Compose">
      <ComposeScene />
    </Sequence>
    <Sequence from={ACCOUNTS.from} durationInFrames={ACCOUNTS.duration} name="Accounts">
      <AccountsScene />
    </Sequence>
    <Sequence from={POPOVER.from} durationInFrames={POPOVER.duration} name="Popover">
      <PopoverScene />
    </Sequence>
    <Sequence from={WIDGETS.from} durationInFrames={WIDGETS.duration} name="Widgets">
      <WidgetsScene />
    </Sequence>
    <Sequence from={END.from} durationInFrames={END.duration} name="End">
      <EndScene />
    </Sequence>
  </AbsoluteFill>
);
