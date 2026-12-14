#!/usr/bin/env node
// Standard Model Context Protocol (MCP) stdio Server for Anime 3D Relight Studio
// Compatible with Antigravity, Claude Code, Cursor, Codex, and any JSON-RPC 2.0 MCP client.

import readline from 'node:readline';
import {
  ensureStudioServer,
  loadPresets,
  relightImageHeadless,
  relightVideoHeadless,
} from '../lib/headlessRenderer.mjs';

const SERVER_INFO = {
  name: 'anime-3d-relight-studio',
  version: '1.0.0',
};

const COMMON_LIGHT_PROPS = {
  preset: {
    type: 'string',
    enum: ['lighting', 'text_projection', 'stripe_sweep'],
    description: 'Curated look preset: lighting (1. 灯光打光), text_projection (2. 文字投影), stripe_sweep (3. 条纹光影闪过).',
  },
  viewMode: {
    type: 'string',
    enum: ['final', 'lightpass', 'depth', 'normal', 'mesh3d'],
    description: 'Output pass: final (relit+glow), lightpass (monochrome 3D light/shadow matte), depth (FP16 depth), normal (3D surface normals), mesh3d (displaced 3D relief mesh).',
  },
  lightType: {
    type: 'integer',
    enum: [0, 1, 2, 3],
    description: 'Override light type: 0=Point, 1=Spot, 2=Venetian Stripes, 3=3D Gobo Text Projector.',
  },
  lightX: { type: 'number', description: 'Normalized screen X position of 3D light (0..1, left to right).' },
  lightY: { type: 'number', description: 'Normalized screen Y position of 3D light (0..1, top to bottom).' },
  lightZ: { type: 'number', description: '3D Z depth of light (-0.3..1.6; smaller = closer to subject surface).' },
  lightColor: { type: 'string', description: 'Hex color of light (e.g. "#88ccff", "#ff3b5c", "#ffb85c").' },
  lightIntensity: { type: 'number', description: 'Light brightness multiplier (0.2..6.0).' },
  lightFalloff: { type: 'number', description: 'Distance attenuation rate (0.1..12.0).' },
  goboText: { type: 'string', description: 'Text projected onto 3D facial relief when lightType=3 or preset=text_projection.' },
  reliefScale: { type: 'number', description: '3D relief depth extrusion strength (0.05..1.5).' },
  shadowStrength: { type: 'number', description: '3D raymarched self-shadow intensity (0..1).' },
  ambientBase: { type: 'number', description: 'Dark silhouette ambient base level (0..0.4).' },
  glowIntensity: { type: 'number', description: 'Dual Kawase Optical Glow strength (0..3.0).' },
  tintStrength: { type: 'number', description: 'AMV tritone color grading strength (0..1).' },
  lightBlur: { type: 'number', description: 'Depth-aware light matte smoothing (0..1).' },
};

const TOOLS = [
  {
    name: 'list_presets',
    description: 'List all available Anime 3D Relight Studio presets (lighting, text_projection, stripe_sweep) and check local DirectML GPU backend readiness.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_studio_status',
    description: 'Ensure the local Anime 3D Relight GPU server is running and return its URL, active GPU backend (DirectML), VDA-Small T=32 status, and NeuFlow v2 optical-flow status.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'relight_image',
    description: 'Run DirectML GPU AI depth estimation + WebGL2 3D raymarched relighting & optical glow on an anime image, saving a PNG (supports Final, Light Pass, Depth, Normal, or 3D Mesh view).',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: {
          type: 'string',
          description: 'Absolute path to input anime image (.png/.jpg/.webp). Omit to render the selected built-in demo preset image.',
        },
        outputPath: {
          type: 'string',
          description: 'Absolute path for the rendered output PNG file.',
        },
        ...COMMON_LIGHT_PROPS,
      },
      required: ['outputPath'],
    },
  },
  {
    name: 'relight_video',
    description: 'Run Video-Depth-Anything-Small (32-frame temporal attention, DirectML GPU) + NeuFlow v2 bidirectional optical-flow stabilization + WebGL2 3D relighting on an anime video clip and export an H.264 MP4 (preserving original audio).',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: {
          type: 'string',
          description: 'Absolute path to input anime video (.mp4/.mov/.webm).',
        },
        outputPath: {
          type: 'string',
          description: 'Absolute path for the exported H.264 MP4 file.',
        },
        startTime: { type: 'number', description: 'Optional clip start offset in seconds (default 0).' },
        duration: { type: 'number', description: 'Optional clip duration in seconds (default full clip up to maxFrames).' },
        maxFrames: { type: 'integer', description: 'Maximum frames to process (default 144).' },
        enableFlow: { type: 'boolean', description: 'Enable NeuFlow v2 bidirectional optical-flow anti-jitter stabilization (default true).' },
        animateLight: { type: 'boolean', description: 'Enable smooth automatic 3D light sweeping animation across frames (default false).' },
        ...COMMON_LIGHT_PROPS,
      },
      required: ['inputPath', 'outputPath'],
    },
  },
  {
    name: 'extract_depth',
    description: 'Extract an AI-estimated 3D depth map (or normal map / 3D light pass) from an anime image or video using DirectML GPU (Depth Anything V2 Small for images; VDA-Small T=32 + NeuFlow v2 for videos).',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: 'Absolute path to input image or video.' },
        outputPath: { type: 'string', description: 'Absolute output path (.png for image, .mp4 for video).' },
        mapType: {
          type: 'string',
          enum: ['depth', 'normal', 'lightpass'],
          description: 'Which geometry/lighting pass to export (default "depth").',
        },
        enableFlow: { type: 'boolean', description: 'Enable NeuFlow v2 optical-flow stabilization for videos (default true).' },
        maxFrames: { type: 'integer', description: 'Max frames for video input (default 144).' },
      },
      required: ['inputPath', 'outputPath'],
    },
  },
];

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  writeMsg({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  writeMsg({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleToolCall(name, args = {}) {
  if (name === 'list_presets') {
    const [presets, health] = await Promise.all([loadPresets(), ensureStudioServer()]);
    const summary = Object.values(presets).map((p) => ({
      id: p.id,
      name: p.name,
      desc: p.desc,
      lightType: p.lightType,
      lightColor: p.lightColor,
    }));
    return { presets: summary, studioUrl: `http://127.0.0.1:${health.port}`, health };
  }

  if (name === 'get_studio_status') {
    const health = await ensureStudioServer();
    return { studioUrl: `http://127.0.0.1:${health.port}`, ...health };
  }

  if (name === 'relight_image') {
    return await relightImageHeadless(args);
  }

  if (name === 'relight_video') {
    return await relightVideoHeadless(args);
  }

  if (name === 'extract_depth') {
    const isVid = /\.(mp4|mov|webm|mkv|avi)$/i.test(args.inputPath || '');
    const viewMode = args.mapType || 'depth';
    if (isVid) {
      return await relightVideoHeadless({
        inputPath: args.inputPath,
        outputPath: args.outputPath,
        viewMode,
        enableFlow: args.enableFlow !== false,
        maxFrames: args.maxFrames || 144,
      });
    }
    return await relightImageHeadless({
      inputPath: args.inputPath,
      outputPath: args.outputPath,
      viewMode,
    });
  }

  throw new Error(`Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const data = await handleToolCall(toolName, toolArgs);
      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      });
      return;
    }

    if (id !== undefined) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (id !== undefined) {
      if (method === 'tools/call') {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }],
        });
      } else {
        sendError(id, -32603, err.message || String(err));
      }
    }
  }
});
