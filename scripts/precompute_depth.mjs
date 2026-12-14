import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateDepth16Png } from '../lib/depthEngine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRESETS_DIR = path.resolve(__dirname, '..', 'public', 'presets');

async function main() {
  const entries = await fs.readdir(PRESETS_DIR);
  const targets = entries.filter(
    (f) => /\.(jpg|jpeg|png|webp)$/i.test(f) && !f.includes('_depth16')
  );

  if (targets.length === 0) {
    console.log('No preset images found in', PRESETS_DIR);
    return;
  }

  for (const file of targets) {
    const fullPath = path.join(PRESETS_DIR, file);
    const stem = file.replace(/\.[^.]+$/, '');
    const outPath = path.join(PRESETS_DIR, `${stem}_depth16.png`);

    console.log(`[Precompute] Running Depth Anything V2 Small (FP32) on ${file}...`);
    const res = await estimateDepth16Png(fullPath, 1024);
    await fs.writeFile(outPath, res.pngBuffer);
    console.log(
      `[Precompute] Saved ${path.basename(outPath)} (${res.width}x${res.height}) in ${res.elapsedMs}ms`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
