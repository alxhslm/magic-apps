# Launch clip

A Remotion timeline that composes the Magimail launch clip from screen takes and the
marketing site's own renders. Nothing here is exported media: it is the edit, kept in
the repo so the next pass starts from a timeline rather than a stack of ffmpeg
commands.

## Sources

- **Takes** come from `tools/record-demo.sh`, one window or region at a time, recorded
  against a demo profile. Nothing else records the product, because a take is a video
  of whatever was on screen.
- **Panels** come from `website/src/assets/shot-*.webp`, which are rendered from
  invented fixtures and are sharper than a screen grab. Copy the ones a beat needs
  into `public/media/`.
- **Artwork** is `website/src/assets/hero-art.svg`, the top hat and envelope lifted out
  of the app icon.

`public/media/` is gitignored: takes are tens of megabytes and are inputs, not
artefacts. Drop the files a composition names into that directory before rendering.

## Running it

```sh
cd tools/video
npm install
npm run studio            # hot-reloading preview
npx remotion still Magimail ../review/frame.png --frame 380
npm run render            # out/magimail.mp4
```

Render stills of each beat first. A layout fault costs seconds to fix in a still and a
full render pass to find otherwise.

## The timeline

`src/LaunchVideo.tsx` holds the scene list as frame ranges and the beats as components;
`src/Root.tsx` registers the composition. `src/theme.ts` carries the site's tokens, so
the indigo, the gilt and the two type families come from one place rather than being
retyped per scene. `src/components.tsx` holds the caption, panel and sparkle pieces.

Type is drawn from the system: SF Pro for display, SF Mono for eyebrows, labels and
commands, matching the website, which sets no web fonts at all.

`review.js` is the four-critic review pass from the workflow this scaffold came from:
one design, text, pacing and brand critic each, reading rendered frames.

## Attribution

The scaffold (composition registry, render config and the workflow this file follows)
is derived from [EveryInc/product-launch-video](https://github.com/EveryInc/product-launch-video),
MIT licensed. The scenes, theme and components are ours.
