const dir = '/Users/alexhaslam/.paseo/worktrees/3lq27qez/spiky-penguin/out/review/clip';
const files = [
  'f-0.5.png',
  'f-1.0.png',
  'f-2.0.png',
  'f-4.0.png',
  'f-7.0.png',
  'f-9.5.png',
  'f-11.0.png',
  'f-13.0.png',
  'f-15.5.png',
  'f-17.0.png',
  'f-19.0.png',
  'f-21.0.png',
  'f-22.5.png',
  'f-24.0.png',
  'f-25.0.png',
  'f-27.0.png',
  'f-27.8.png',
];
const list = files.map((f, i) => `${i + 1}. ${dir}/${f}`).join('\n');

const context = `You are reviewing stills from a first-pass 28-second product launch video for Magimail, a native macOS client for Gmail, destined for Reddit (r/macapps) and X. 1920x1080, 30fps, no audio, all text burned in.

Read every frame below with the read tool, in order. Read nothing else and change nothing.

${list}

Beat map by timestamp: 0.0-1.2 title card (top-hat art, eyebrow MAGIMAIL, headline "Gmail, as a Mac app."); 1.2-10.0 real screen recording of the quick-compose hotkey opening a compose window over the desktop; 10.0-16.0 marketing-site render of the inbox window with two account tabs and a slow push-in; 16.0-21.0 render of the menu bar popover carrying a verification-code band and a Copy button; 21.0-24.5 render of the desktop widgets; 24.5-28.0 end card with "Tame your inbox with a little sorcery.", the brew install command in mono, and MACMAGIC.APP.

Brand context: the marketing site is a "darkened stage" — indigo velvet ground (#0b0918), warm off-white text (#f4f1ea), gilt (#f5c24c) as the only bold accent, SF Pro for display type and SF Mono for eyebrows, labels and commands.`;

const briefs = [
  {
    key: 'design',
    task: `${context}

You are the design and layout critic. Judge composition, alignment, proportions, cropping, and whether anything looks off-kilter or amateur. Check that panels are optically centred on the stage, that the shadow and corner radius are consistent, that the push-in crops nothing it should not, and that the margin between panel and caption is right at every point in the drift. Note anything clipped at a frame edge.

Return a prioritised list of concrete fixes, most damaging first. For each: timestamp, what is wrong, the specific change. Be blunt and specific; do not praise.`,
  },
  {
    key: 'text',
    task: `${context}

You are the text and readability critic. Judge legibility at 720p and on a phone, contrast against the indigo ground, truncation, awkward line breaks, typos. Check the eyebrow and headline pairing on every captioned beat, the short rule before each eyebrow, the mono command on the end card, and the smallest text anywhere in frame. Judge as a viewer glancing at a muted autoplaying video on a 5-inch screen.

Return a prioritised list of concrete fixes, most damaging first. For each: timestamp, what is wrong, the specific change. Be blunt and specific; do not praise.`,
  },
  {
    key: 'narrative',
    task: `${context}

You are the narrative and pacing critic. Judge the arc, whether the product appears fast enough, where attention sags, whether each beat earns its seconds, and whether the ending asks for anything. There is one real motion beat (the compose pop-out) and three static panels with a push-in. Judge whether that imbalance is fatal for a Reddit post, and say which seconds you would cut and which you would lengthen.

Return a prioritised list of concrete fixes, most damaging first. For each: timestamp, what is wrong, the specific change. Be blunt and specific; do not praise.`,
  },
  {
    key: 'brand',
    task: `${context}

You are the brand consistency critic. Judge whether this reads as the same product as macmagic.app: type families and weights, colour usage, restraint of the gilt accent, and whether the real screen recording and the site's renders sit together coherently (the recording is dark mode, the renders are light). Flag anything that looks like a different company, or like a template.

Return a prioritised list of concrete fixes, most damaging first. For each: timestamp, what is wrong, the specific change. Be blunt and specific; do not praise.`,
  },
];

const results = await runs.all(
  briefs.map((b) => ({ key: b.key, agent: 'reviewer', task: b.task })),
);
return results
  .map((r, i) => `===== ${briefs[i].key.toUpperCase()} =====\n${r.output}`)
  .join('\n\n');
