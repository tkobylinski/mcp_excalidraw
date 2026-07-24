import dotenv from 'dotenv';

// Load environment variables once for every entry point (MCP server, CLI, canvas server)
dotenv.config();

// Express server configuration
export const EXPRESS_SERVER_URL = process.env.EXPRESS_SERVER_URL || 'http://127.0.0.1:3000';
export const ENABLE_CANVAS_SYNC = process.env.ENABLE_CANVAS_SYNC !== 'false'; // Default to true

// Opt-out for auto-starting the canvas server from the CLI / MCP server
export const EXCALIDRAW_NO_AUTOSTART = process.env.EXCALIDRAW_NO_AUTOSTART === '1';

// Safe file path validation base directory (see sanitizeFilePath)
export const ALLOWED_EXPORT_DIR = process.env.EXCALIDRAW_EXPORT_DIR || process.cwd();

// Excalidraw+ workspace API (used by push_scene_to_cloud). Public beta API —
// see https://plus.excalidraw.com/docs/api. Not set = push_scene_to_cloud
// fails closed with a clear "not configured" error, no silent fallback.
export const EXCALIDRAW_PLUS_API_KEY = process.env.EXCALIDRAW_PLUS_API_KEY || '';
export const EXCALIDRAW_PLUS_API_BASE = process.env.EXCALIDRAW_PLUS_API_BASE || 'https://api.excalidraw.com/api/v1';
export const EXCALIDRAW_PLUS_COLLECTION_NAME = process.env.EXCALIDRAW_PLUS_COLLECTION_NAME || 'personal/dev';
