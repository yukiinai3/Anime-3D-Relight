#!/usr/bin/env node
// Universal Headless CLI for Anime 3D Relight Studio
// Any agent or automation script can invoke this directly without MCP setup!

import {
  loadPresets,
  ensureStudioServer,
  relightImageHeadless,
  relightVideoHeadless,
} from '../lib/headlessRenderer.mjs';

function parseArgs(argv) {
  const cmd = argv[0];
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    }
  }
  return { cmd, opts };
}

function num(v) { return v !== undefined ? Number(v) : undefined; }

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));

  if (!cmd || cmd === 'help' || opts.help) {
    console.log(`Anime 3D Relight Studio CLI
Usage:
  node bin/relight-cli.mjs status
  node bin/relight-cli.mjs presets
  node bin/relight-cli.mjs image --in <img.png> --out <out.png> [--preset lighting|text_projection|stripe_sweep] [--view final|lightpass|depth|normal|mesh3d] [--color "#88ccff"] [--text "LOVE ME"] [--x 0.5] [--y 0.5] [--z 0.36]
  node bin/relight-cli.mjs video --in <clip.mp4> --out <out.mp4> [--preset lighting] [--view final] [--animate] [--no-flow] [--max-frames 144]`);
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify(await ensureStudioServer(), null, 2));
    return;
  }

  if (cmd === 'presets') {
    console.log(JSON.stringify(await loadPresets(), null, 2));
    return;
  }

  const common = {
    inputPath: opts.in,
    outputPath: opts.out,
    preset: opts.preset || 'lighting',
    viewMode: opts.view || 'final',
    lightType: num(opts['light-type']),
    lightX: num(opts.x),
    lightY: num(opts.y),
    lightZ: num(opts.z),
    lightColor: opts.color,
    lightIntensity: num(opts.intensity),
    lightFalloff: num(opts.falloff),
    goboText: opts.text,
    reliefScale: num(opts.relief),
    shadowStrength: num(opts.shadow),
    ambientBase: num(opts.ambient),
    glowIntensity: num(opts.glow),
  };

  if (cmd === 'image') {
    const res = await relightImageHeadless(common);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'video') {
    const res = await relightVideoHeadless({
      ...common,
      startTime: num(opts.start) || 0,
      duration: num(opts.duration) || 0,
      maxFrames: num(opts['max-frames']) || 144,
      enableFlow: !opts['no-flow'],
      animateLight: Boolean(opts.animate),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
