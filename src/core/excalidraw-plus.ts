import { ServerElement, ExcalidrawFile } from '../types.js';
import { expandElementsForExport } from './expand-elements.js';
import {
  EXCALIDRAW_PLUS_API_KEY,
  EXCALIDRAW_PLUS_API_BASE,
  EXCALIDRAW_PLUS_COLLECTION_NAME
} from './config.js';
import logger from '../utils/logger.js';

// Excalidraw+'s scene-content validation is stricter than the open-source
// .excalidraw format that expandElementsForExport targets. Two extra passes
// are needed on its output (ported from the pre-v2.0.0 cleanElementsForShare
// modifications; kept here so the shared expander stays upstream-shaped):
//
// 1. Arrow bindings need a real fixedPoint [number, number] tuple and a known
//    mode enum — the expander emits fixedPoint: null for server-resolved and
//    synthesized bindings. Drop the binding rather than fabricate coordinates:
//    the arrow's points are already absolute, so it renders identically, just
//    without "stays attached if shape moves".
// 2. boundElements must be rebuilt from authoritative child-side declarations
//    (text.containerId, arrow start/endBinding.elementId) instead of trusted
//    verbatim — stale parent-side references, or bindings dropped by pass 1,
//    get rejected on any mismatch in either direction.
function sanitizeBindingForExternal(binding: any): Record<string, any> | null | undefined {
  if (binding === null || binding === undefined) return binding;
  if (!Array.isArray(binding.fixedPoint) || binding.fixedPoint.length !== 2) {
    return null;
  }
  const validModes = ['inside', 'orbit', 'skip'];
  return {
    ...binding,
    mode: validModes.includes(binding.mode) ? binding.mode : 'inside'
  };
}

function strictifyForExternal(elements: Record<string, any>[]): Record<string, any>[] {
  const out: Record<string, any>[] = elements.map(el => {
    if (el.type === 'arrow' || el.type === 'line') {
      return {
        ...el,
        startBinding: sanitizeBindingForExternal(el.startBinding) ?? null,
        endBinding: sanitizeBindingForExternal(el.endBinding) ?? null
      };
    }
    return { ...el };
  });

  const boundChildren = new Map<string, { type: string; id: string }[]>();
  const addBoundChild = (containerId: string, entry: { type: string; id: string }): void => {
    const list = boundChildren.get(containerId) ?? [];
    list.push(entry);
    boundChildren.set(containerId, list);
  };
  for (const el of out) {
    if (el.type === 'text' && el.containerId) {
      addBoundChild(el.containerId, { type: 'text', id: el.id });
    } else if (el.type === 'arrow' || el.type === 'line') {
      if (el.startBinding?.elementId) addBoundChild(el.startBinding.elementId, { type: 'arrow', id: el.id });
      if (el.endBinding?.elementId) addBoundChild(el.endBinding.elementId, { type: 'arrow', id: el.id });
    }
  }
  for (const el of out) {
    el.boundElements = boundChildren.get(el.id) ?? null;
  }

  return out;
}

interface ExcalidrawPlusCollection {
  id: string;
  name: string;
}

interface ListCollectionsResponse {
  hasNextPage: boolean;
  data: ExcalidrawPlusCollection[];
}

interface CreateSceneResponse {
  metadata: {
    id: string;
    name: string;
    collection: string;
  };
}

async function plusRequest<T>(path: string, init?: RequestInit): Promise<T> {
  if (!EXCALIDRAW_PLUS_API_KEY) {
    throw new Error(
      'EXCALIDRAW_PLUS_API_KEY is not set. Add it to .env to enable pushing to Excalidraw+ ' +
      '(create a key in your Excalidraw+ workspace settings).'
    );
  }

  const response = await fetch(`${EXCALIDRAW_PLUS_API_BASE}${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${EXCALIDRAW_PLUS_API_KEY}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {})
    }
  });

  const body = await response.json().catch(() => null) as any;
  if (!response.ok) {
    const message = body?.message || body?.error || `${response.status} ${response.statusText}`;
    throw new Error(`Excalidraw+ API error: ${message}`);
  }
  return body as T;
}

// Cached for the process lifetime — the canvas server is manually
// start/stopped per session (docs/architecture/excalidraw-mcp.md), so a
// renamed/recreated collection is picked up on next start rather than
// re-fetched on every push.
let cachedCollectionId: string | null = null;

async function resolveCollectionId(): Promise<string> {
  if (cachedCollectionId) return cachedCollectionId;

  let offset = 0;
  const limit = 100;
  for (;;) {
    const page = await plusRequest<ListCollectionsResponse>(`/collections?limit=${limit}&offset=${offset}`);
    const match = page.data.find(
      c => c.name.toLowerCase() === EXCALIDRAW_PLUS_COLLECTION_NAME.toLowerCase()
    );
    if (match) {
      cachedCollectionId = match.id;
      return match.id;
    }
    if (!page.hasNextPage) break;
    offset += limit;
  }

  throw new Error(
    `No Excalidraw+ collection named "${EXCALIDRAW_PLUS_COLLECTION_NAME}" found in your workspace. ` +
    `Set EXCALIDRAW_PLUS_COLLECTION_NAME in .env to match an existing collection.`
  );
}

// Title guess mirrors describeSceneBrief's heuristic (largest-fontSize text)
// so the pushed scene's name matches what the announcement described.
function deriveSceneName(elements: ServerElement[]): string {
  let titleGuess: string | undefined;
  let bestFontSize = -1;
  for (const el of elements) {
    const text = el.text ?? el.label?.text;
    if (!text) continue;
    const fontSize = el.fontSize ?? 0;
    if (fontSize > bestFontSize) {
      bestFontSize = fontSize;
      titleGuess = text;
    }
  }

  const name = titleGuess?.trim();
  if (name) return name.length > 80 ? `${name.slice(0, 77)}...` : name;

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16);
  return `Canvas push ${timestamp}`;
}

export interface PushToExcalidrawPlusResult {
  sceneId: string;
  sceneName: string;
  collectionName: string;
}

// Push the given scene into the configured Excalidraw+ collection: create an
// empty named scene, then write its content. Two API calls because the
// Excalidraw+ API separates scene metadata from scene content.
export async function pushSceneToExcalidrawPlus(
  elements: ServerElement[],
  files: Record<string, ExcalidrawFile> = {}
): Promise<PushToExcalidrawPlusResult> {
  if (elements.length === 0) {
    throw new Error('Canvas is empty — nothing to push');
  }

  const collectionId = await resolveCollectionId();
  const sceneName = deriveSceneName(elements);

  const created = await plusRequest<CreateSceneResponse>(
    `/collections/${collectionId}/scenes`,
    {
      method: 'POST',
      body: JSON.stringify({ name: sceneName, pinned: false })
    }
  );
  const sceneId = created.metadata.id;

  const cleanedElements = strictifyForExternal(expandElementsForExport(elements));

  try {
    await plusRequest(`/scenes/${sceneId}/content`, {
      method: 'PUT',
      body: JSON.stringify({
        type: 'excalidraw',
        version: 2,
        source: 'mcp-excalidraw-server',
        elements: cleanedElements,
        appState: { viewBackgroundColor: '#ffffff' },
        files
      })
    });
  } catch (error) {
    // Don't leave an empty orphan scene behind on a failed content push.
    // Best-effort: if the rollback itself fails, surface the original error
    // (with a note) rather than the cleanup failure.
    try {
      await plusRequest(`/scenes/${sceneId}`, { method: 'DELETE' });
    } catch (cleanupError) {
      logger.warn(
        `Failed to roll back empty scene ${sceneId} after content push failure:`,
        (cleanupError as Error).message
      );
    }
    throw error;
  }

  logger.info(
    `Pushed scene "${sceneName}" to Excalidraw+ collection "${EXCALIDRAW_PLUS_COLLECTION_NAME}" (scene ${sceneId})`
  );

  return { sceneId, sceneName, collectionName: EXCALIDRAW_PLUS_COLLECTION_NAME };
}
