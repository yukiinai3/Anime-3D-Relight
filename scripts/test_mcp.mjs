import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MCP_SERVER = path.join(ROOT, 'mcp', 'server.mjs');
const TEST_OUT = path.join(ROOT, 'outputs', 'mcp_test_render.png');

function runMcpSession() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));

    const pending = new Map();
    let buffer = '';

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        }
      }
    });

    const call = (id, method, params = {}) =>
      new Promise((res, rej) => {
        pending.set(id, { res, rej });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    (async () => {
      try {
        const init = await call(1, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-self-test', version: '1.0.0' },
        });
        console.log('[1] MCP initialize OK:', init.serverInfo);

        const list = await call(2, 'tools/list', {});
        console.log('[2] MCP tools/list OK:', list.tools.map((t) => t.name));

        const presetsRes = await call(3, 'tools/call', { name: 'list_presets', arguments: {} });
        const presetsJson = JSON.parse(presetsRes.content[0].text);
        console.log('[3] list_presets OK:', presetsJson.presets.map((p) => p.id), 'GPU:', presetsJson.health.backend);

        const renderRes = await call(4, 'tools/call', {
          name: 'relight_image',
          arguments: {
            preset: 'lighting',
            viewMode: 'final',
            lightColor: '#ff3b5c',
            outputPath: TEST_OUT,
          },
        });
        if (renderRes.isError) throw new Error(renderRes.content[0].text);
        const renderJson = JSON.parse(renderRes.content[0].text);
        const st = await fs.stat(renderJson.outputPath);
        console.log('[4] relight_image Headless WebGL2 OK:', {
          outputPath: renderJson.outputPath,
          width: renderJson.width,
          height: renderJson.height,
          bytes: st.size,
          elapsedMs: renderJson.elapsedMs,
        });

        child.kill();
        resolve();
      } catch (err) {
        child.kill();
        reject(new Error(`${err.message}\nstderr: ${stderr}`));
      }
    })();
  });
}

runMcpSession().catch((err) => {
  console.error('[MCP Test FAILED]', err);
  process.exit(1);
});
