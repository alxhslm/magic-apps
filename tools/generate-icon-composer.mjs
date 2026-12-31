#!/usr/bin/env node
//
// Builds an Icon Composer document (`AppIcon.icon`) from an app's `build/icon.svg`.
//
// The SVG stays the one source of truth: its groups are tagged with `data-layer`,
// and each layer is rendered full-bleed at 1024. The document's background is a
// fill rather than a layer so the system can derive the Clear and Tinted
// backdrops; the dark appearance overrides the fill instead of relying on the
// system darkening the artwork.
//
// Usage: node tools/generate-icon-composer.mjs <magimail|magical>

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = process.argv[2];

if (APP !== 'magimail' && APP !== 'magical') {
  console.error(`usage: generate-icon-composer.mjs <magimail|magical>`);
  process.exit(2);
}

// The squircle body in icon.svg is inset to 448 of 512, as the legacy iconset
// generator expects. Icon Composer's canvas is the body itself, so the layer
// render crops to that body and lets the system mask and shadow it.
const BODY_VIEWBOX = '32 32 448 448';
const LAYER_SIZE = 1024;

// Shared suite background: identical stops in both apps' icon.svg. Dark deepens
// the indigo so the icon reads as dark on a dark Dock while the artwork keeps
// its contrast instead of being darkened wholesale.
const LIGHT_BACKGROUND = ['#2E297C', '#5149B8'];
const DARK_BACKGROUND = ['#0D0B20', '#241E56'];

function srgb(hex) {
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16) / 255;
  const g = parseInt(value.slice(2, 4), 16) / 255;
  const b = parseInt(value.slice(4, 6), 16) / 255;
  return `extended-srgb:${r.toFixed(5)},${g.toFixed(5)},${b.toFixed(5)},1.00000`;
}

function linearGradient(stops) {
  return { 'linear-gradient': stops.map(srgb) };
}

// CoreSVG ignores display:none, so elements outside the requested layer are cut
// out of the SVG text instead. Each cut balances nested same-name tags so a
// removed group takes its children with it.
function stripLayers(svg, keep) {
  const tagRe = /<(\/?)([a-zA-Z][\w-]*)([^>]*)>/g;
  let out = '';
  let cursor = 0;
  let match;

  while ((match = tagRe.exec(svg))) {
    const [, closing, name, attrs] = match;
    if (closing) continue;

    const tagged = /\sdata-layer="([^"]+)"/.exec(attrs);
    if (!tagged || tagged[1] === keep) continue;

    out += svg.slice(cursor, match.index);

    if (/\/\s*$/.test(attrs)) {
      cursor = tagRe.lastIndex;
      continue;
    }

    let depth = 1;
    const innerRe = new RegExp(`<(/?)${name}\\b[^>]*>`, 'g');
    innerRe.lastIndex = tagRe.lastIndex;
    let inner;
    while (depth > 0 && (inner = innerRe.exec(svg))) {
      if (inner[1]) depth -= 1;
      else if (!/\/\s*$/.test(inner[0])) depth += 1;
    }
    const end = inner ? innerRe.lastIndex : svg.length;
    tagRe.lastIndex = end;
    cursor = end;
  }

  return out + svg.slice(cursor);
}

// Rewrites the root to the full-bleed body, drops the legacy squircle clip and
// cuts every layer except the one being rendered. Untagged decoration (the outer
// squircle and its shadow) is background art for the legacy `.icns`.
function layerSvg(source, layer) {
  const root = source.replace(/<svg[^>]*>/, (tag) =>
    tag
      .replace(/\bviewBox="[^"]*"/, `viewBox="${BODY_VIEWBOX}"`)
      .replace(/\bwidth="[^"]*"/, `width="${LAYER_SIZE}"`)
      .replace(/\bheight="[^"]*"/, `height="${LAYER_SIZE}"`),
  );

  return stripLayers(root, layer).replace(/\sclip-path="url\(#macSquircle(?:Cal)?\)"/g, '');
}

// Applies a named palette's overrides from the SVG: any gradient with a
// `-<suffix>` sibling is swapped in, and flat fills and strokes named by
// `data-<suffix>-fill` and `data-<suffix>-stroke` replace the light ones.
function applyPalette(svg, suffix) {
  const gradientIds = [
    ...svg.matchAll(new RegExp(`<(?:linear|radial)Gradient id="([^"]+)-${suffix}"`, 'g')),
  ].map((match) => match[1]);
  let out = svg;
  for (const id of gradientIds) {
    out = out.replaceAll(`url(#${id})`, `url(#${id}-${suffix})`);
  }

  return out.replace(/<[a-zA-Z][^>]*>/g, (tag) => {
    const fill = new RegExp(`\\sdata-${suffix}-fill="([^"]+)"`).exec(tag);
    const stroke = new RegExp(`\\sdata-${suffix}-stroke="([^"]+)"`).exec(tag);
    let result = tag;
    if (fill) result = result.replace(/\sfill="[^"]*"/, ` fill="${fill[1]}"`);
    if (stroke) result = result.replace(/\sstroke="[^"]*"/, ` stroke="${stroke[1]}"`);
    return result;
  });
}

const appDir = join(REPO_ROOT, 'apps', APP);
const svgPath = join(appDir, 'build', 'icon.svg');
const iconDir = join(appDir, 'build', 'AppIcon.icon');
const assetsDir = join(iconDir, 'Assets');
const source = readFileSync(svgPath, 'utf8');

rmSync(iconDir, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

function renderLayer(svg, fileName) {
  const svgFile = join(assetsDir, `${fileName}.svg`);
  writeFileSync(svgFile, svg);
  execFileSync(
    'swift',
    [
      join(REPO_ROOT, 'tools', 'render-icon-layer.swift'),
      svgFile,
      join(assetsDir, `${fileName}.png`),
      String(LAYER_SIZE),
    ],
    { stdio: 'inherit' },
  );
  rmSync(svgFile);
}

renderLayer(layerSvg(source, 'backdrop'), 'backdrop');

const markSvg = layerSvg(source, 'mark');
renderLayer(markSvg, 'mark');
renderLayer(applyPalette(markSvg, 'dark'), 'mark-dark');
renderLayer(applyPalette(markSvg, 'mono'), 'mark-mono');

const document = {
  'fill-specializations': [
    { value: linearGradient(LIGHT_BACKGROUND) },
    { appearance: 'dark', value: linearGradient(DARK_BACKGROUND) },
  ],
  groups: [
    // Icon Composer 1.2 stacks the first group on top. The mark goes first so
    // the backdrop's stars and glow sit behind it.
    {
      name: 'Mark',
      layers: [
        {
          name: 'Mark',
          'image-name-specializations': [
            { value: 'mark.png' },
            { appearance: 'dark', value: 'mark-dark.png' },
            { appearance: 'tinted', value: 'mark-mono.png' },
          ],
          glass: false,
        },
      ],
      shadow: { kind: 'neutral', opacity: 0.35 },
      specular: true,
      translucency: { enabled: false, value: 0.5 },
    },
    {
      name: 'Backdrop',
      layers: [{ name: 'Backdrop', 'image-name': 'backdrop.png', glass: false }],
      shadow: { kind: 'none', opacity: 0 },
      specular: false,
      translucency: { enabled: false, value: 0.5 },
    },
  ],
  'supported-platforms': { squares: ['macOS'] },
};

writeFileSync(join(iconDir, 'icon.json'), JSON.stringify(document, null, 2) + '\n');

console.log(`Generated ${iconDir}`);
