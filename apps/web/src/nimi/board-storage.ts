import type { NimiAppScope, NimiRequireRuntimeReason } from '@nimiplatform/app-shell';
import { isNimiStorageNotFoundError } from '@nimiplatform/sdk/app';
import type { NimiJsonValue } from '@nimiplatform/sdk/contracts';
import type { PlaitElement, PlaitTheme, Viewport } from '@plait/core';
import { DrawnixExportedType, VERSIONS, isValidDrawnixData } from '@drawnix/drawnix';
import {
  getNimiSessionState,
  getPassiveNimiScope,
  guardNimiRuntime,
  isNimiConnectionRequiredResult,
  onNimiSessionCleared,
  resolveNimiScopeViewKey,
} from './runtime';

export const BOARDS_INDEX_PATH = 'drawnix/v1/boards-index.json';
export const BOARDS_JSON_PREFIX = 'drawnix/v1/boards/';
export const BOARDS_ASSETS_PREFIX = 'drawnix/v1/board-assets/';
export const BOARDS_INDEX_FORMAT = 'drawnix.nimi-boards-index/v1';

/** Keep direct JSON writes comfortably below Runtime's 256 KiB single-doc limit. */
export const INLINE_JSON_LIMIT_BYTES = 200 * 1024;
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;
const MAX_SAVED_BOARDS = 60;

export interface DrawnixBoardSnapshot {
  readonly type: DrawnixExportedType.drawnix;
  readonly version: number;
  readonly source: 'web';
  readonly elements: PlaitElement[];
  readonly viewport: Viewport;
  readonly theme?: PlaitTheme;
}

export interface SavedBoardEntry {
  readonly id: string;
  readonly name: string;
  readonly elementCount: number;
  readonly savedAt: string;
  readonly sizeBytes: number;
  readonly storageKind: 'json' | 'assets';
  readonly path: string;
  readonly sha256?: string;
}

export interface SavedBoardsIndex {
  readonly format: typeof BOARDS_INDEX_FORMAT;
  readonly revision: number;
  readonly updatedAt: string;
  readonly entries: readonly SavedBoardEntry[];
}

export type RuntimeStorage = NimiAppScope['client']['storage'];

export type ListSavedBoardsResult =
  | {
      readonly status: 'connected';
      readonly viewKey: string;
      readonly entries: SavedBoardEntry[];
    }
  | {
      readonly status: 'connection-required';
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    };

export type SaveBoardResult =
  | {
      readonly status: 'saved';
      readonly entry: SavedBoardEntry;
      readonly entries: SavedBoardEntry[];
    }
  | {
      readonly status: 'connection-required';
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    };

export type LoadBoardResult =
  | {
      readonly status: 'loaded';
      readonly entry: SavedBoardEntry;
      readonly snapshot: DrawnixBoardSnapshot;
    }
  | {
      readonly status: 'not-found';
    }
  | {
      readonly status: 'connection-required';
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    };

export type DeleteBoardResult =
  | {
      readonly status: 'deleted';
      readonly entries: SavedBoardEntry[];
    }
  | {
      readonly status: 'connection-required';
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    };

interface CachedBoardsState {
  viewKey: string;
  entries: SavedBoardEntry[];
  revision: number;
}

let cachedState: CachedBoardsState | null = null;
let activeSavedBoardId: string | null = null;
const cacheListeners = new Set<() => void>();

function notifyCacheListeners(): void {
  for (const listener of cacheListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

onNimiSessionCleared(() => {
  cachedState = null;
  activeSavedBoardId = null;
  notifyCacheListeners();
});

function reconcileCachedViewKey(viewKey: string): void {
  if (cachedState && cachedState.viewKey !== viewKey) {
    cachedState = null;
    activeSavedBoardId = null;
    notifyCacheListeners();
  }
}

export function subscribeBoardStorageCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

export function clearBoardStorageCache(): void {
  cachedState = null;
  activeSavedBoardId = null;
  notifyCacheListeners();
}

export function getCachedSavedBoards(): readonly SavedBoardEntry[] {
  return cachedState?.entries ?? [];
}

export function getActiveSavedBoardId(): string | null {
  return activeSavedBoardId;
}

export function setActiveSavedBoardId(id: string | null): void {
  activeSavedBoardId = id;
  notifyCacheListeners();
}

export async function computePrefixedSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `sha256:${hex}`;
}

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      if (bytes.byteLength === 0) {
        return;
      }
      for (let offset = 0; offset < bytes.byteLength; offset += ASSET_WRITE_CHUNK_BYTES) {
        yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES));
      }
    },
  };
}

async function readAssetBytes(
  assets: RuntimeStorage['assets'],
  relativePath: string
): Promise<Uint8Array> {
  const result = await assets.read({ relativePath });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of result.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function sanitizeSlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return cleaned || 'board';
}

function createBoardId(name: string): string {
  const slug = sanitizeSlug(name);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(16).slice(2, 10);
  return `${slug}-${rand}`;
}

export function buildBoardSnapshot(input: {
  elements: PlaitElement[];
  viewport?: Viewport;
  theme?: PlaitTheme;
}): DrawnixBoardSnapshot {
  return {
    type: DrawnixExportedType.drawnix,
    version: VERSIONS.drawnix,
    source: 'web',
    elements: JSON.parse(JSON.stringify(input.elements ?? [])) as PlaitElement[],
    viewport: input.viewport ? { ...input.viewport } : { zoom: 1 },
    ...(input.theme ? { theme: { ...input.theme } } : {}),
  };
}

function parseBoardsIndex(value: unknown): SavedBoardsIndex | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Partial<SavedBoardsIndex>;
  if (record.format !== BOARDS_INDEX_FORMAT || !Array.isArray(record.entries)) {
    return null;
  }
  return {
    format: BOARDS_INDEX_FORMAT,
    revision: typeof record.revision === 'number' ? record.revision : 0,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    entries: record.entries,
  };
}

async function readIndex(
  storage: Pick<RuntimeStorage, 'readJson'>
): Promise<SavedBoardsIndex | null> {
  try {
    const doc = await storage.readJson(BOARDS_INDEX_PATH);
    return parseBoardsIndex(doc.value);
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

async function writeIndex(
  storage: Pick<RuntimeStorage, 'writeJson'>,
  entries: SavedBoardEntry[],
  previousRevision: number
): Promise<SavedBoardsIndex> {
  const nextIndex: SavedBoardsIndex = {
    format: BOARDS_INDEX_FORMAT,
    revision: previousRevision + 1,
    updatedAt: new Date().toISOString(),
    entries: entries.slice(0, MAX_SAVED_BOARDS),
  };
  await storage.writeJson(BOARDS_INDEX_PATH, nextIndex as unknown as NimiJsonValue);
  return nextIndex;
}

/**
 * Passive listing: reads saved boards ONLY if already connected.
 * Never opens Nimi Center or prompts for sign-in.
 */
export async function listSavedBoardsPassive(): Promise<{
  connected: boolean;
  viewKey: string | null;
  entries: SavedBoardEntry[];
}> {
  const scope = getPassiveNimiScope();
  if (!scope) {
    const currentViewKey = getNimiSessionState().viewKey;
    if (cachedState && currentViewKey !== null && cachedState.viewKey !== currentViewKey) {
      clearBoardStorageCache();
    }
    return {
      connected: false,
      viewKey: cachedState?.viewKey ?? null,
      entries: [...(cachedState?.entries ?? [])],
    };
  }
  const viewKey = resolveNimiScopeViewKey(scope);
  reconcileCachedViewKey(viewKey);
  const index = await readIndex(scope.client.storage);
  const entries = [...(index?.entries ?? [])].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  cachedState = {
    viewKey,
    entries,
    revision: index?.revision ?? 0,
  };
  notifyCacheListeners();
  return { connected: true, viewKey, entries };
}

/** Explicit user-initiated connect & list for the Nimi PC Saved Boards dialog. */
export async function connectAndListSavedBoards(): Promise<ListSavedBoardsResult> {
  const guard = await guardNimiRuntime({
    feature: 'Nimi PC Saved Boards',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    throw new Error('Nimi PC Saved Boards unavailable.');
  }

  const viewKey = resolveNimiScopeViewKey(guard.scope);
  reconcileCachedViewKey(viewKey);
  const index = await readIndex(guard.scope.client.storage);
  const entries = [...(index?.entries ?? [])].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  cachedState = {
    viewKey,
    entries,
    revision: index?.revision ?? 0,
  };
  notifyCacheListeners();
  return {
    status: 'connected',
    viewKey,
    entries,
  };
}

/**
 * Core storage write helper: writes small boards (<= 200 KiB) directly to JSON storage,
 * and spills larger boards (> 200 KiB) to `storage.assets` with SHA-256 verification.
 */
export async function writeBoardPayload(
  storage: Pick<RuntimeStorage, 'writeJson' | 'assets'>,
  id: string,
  snapshot: DrawnixBoardSnapshot
): Promise<{
  readonly storageKind: 'json' | 'assets';
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256?: string;
}> {
  const serialized = JSON.stringify(snapshot);
  const bytes = new TextEncoder().encode(serialized);

  if (bytes.byteLength <= INLINE_JSON_LIMIT_BYTES) {
    const jsonPath = `${BOARDS_JSON_PREFIX}${id}.json`;
    await storage.writeJson(jsonPath, snapshot as unknown as NimiJsonValue);
    return {
      storageKind: 'json',
      path: jsonPath,
      sizeBytes: bytes.byteLength,
    };
  }

  const sha256 = await computePrefixedSha256(bytes);
  const shortHash = sha256.slice('sha256:'.length, 'sha256:'.length + 12);
  const assetPath = `${BOARDS_ASSETS_PREFIX}${id}-${shortHash}.drawnix.json`;
  const written = await storage.assets.write({
    relativePath: assetPath,
    body: bytes.byteLength > ASSET_WRITE_CHUNK_BYTES ? asChunkedStream(bytes) : bytes,
    mediaType: 'application/json',
    overwrite: true,
  });

  if (written.sha256 !== sha256 || written.sizeBytes !== bytes.byteLength) {
    throw new Error(
      `Nimi PC board asset verification failed: expected ${sha256} (${bytes.byteLength} B), got ${written.sha256} (${written.sizeBytes} B).`
    );
  }

  return {
    storageKind: 'assets',
    path: assetPath,
    sizeBytes: bytes.byteLength,
    sha256,
  };
}

export async function readBoardPayload(
  storage: Pick<RuntimeStorage, 'readJson' | 'assets'>,
  entry: SavedBoardEntry
): Promise<DrawnixBoardSnapshot> {
  if (entry.storageKind === 'json') {
    const doc = await storage.readJson(entry.path);
    if (!isValidDrawnixData(doc.value)) {
      throw new Error(`Saved board "${entry.name}" has an invalid Drawnix payload.`);
    }
    return doc.value as DrawnixBoardSnapshot;
  }

  const bytes = await readAssetBytes(storage.assets, entry.path);
  if (entry.sha256) {
    const actualSha = await computePrefixedSha256(bytes);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `Saved board "${entry.name}" integrity check failed: expected ${entry.sha256}, got ${actualSha}.`
      );
    }
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  if (!isValidDrawnixData(parsed)) {
    throw new Error(`Saved board "${entry.name}" asset payload is invalid.`);
  }
  return parsed as DrawnixBoardSnapshot;
}

export async function saveBoardToNimiPc(input: {
  readonly id?: string;
  readonly name: string;
  readonly snapshot: DrawnixBoardSnapshot;
}): Promise<SaveBoardResult> {
  const guard = await guardNimiRuntime({
    feature: 'Save Board to Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    throw new Error('Unable to save board to Nimi PC.');
  }

  const scope = guard.scope;
  const viewKey = resolveNimiScopeViewKey(scope);
  reconcileCachedViewKey(viewKey);
  if (scope.signal.aborted) {
    return { status: 'connection-required', reason: 'disconnected', prompted: false };
  }

  const storage = scope.client.storage;
  const trimmedName = input.name.trim() || 'Untitled Board';
  const id = input.id?.trim() || createBoardId(trimmedName);

  const written = await writeBoardPayload(storage, id, input.snapshot);
  const currentIndex = await readIndex(storage);
  const prevEntries = currentIndex?.entries ?? [];
  const previousEntry = prevEntries.find((item) => item.id === id);

  const nextEntry: SavedBoardEntry = {
    id,
    name: trimmedName,
    elementCount: input.snapshot.elements.length,
    savedAt: new Date().toISOString(),
    sizeBytes: written.sizeBytes,
    storageKind: written.storageKind,
    path: written.path,
    ...(written.sha256 ? { sha256: written.sha256 } : {}),
  };

  const mergedEntries = [nextEntry, ...prevEntries.filter((item) => item.id !== id)];
  const nextIndex = await writeIndex(storage, mergedEntries, currentIndex?.revision ?? 0);

  // Clean up superseded payload if storage kind or path changed.
  if (previousEntry && previousEntry.path !== nextEntry.path) {
    if (previousEntry.storageKind === 'assets') {
      void storage.assets.remove(previousEntry.path).catch(() => undefined);
    } else {
      void storage.removeJson(previousEntry.path).catch(() => undefined);
    }
  }

  cachedState = {
    viewKey,
    entries: [...nextIndex.entries],
    revision: nextIndex.revision,
  };
  activeSavedBoardId = nextEntry.id;
  notifyCacheListeners();

  return {
    status: 'saved',
    entry: nextEntry,
    entries: [...nextIndex.entries],
  };
}

export async function loadBoardFromNimiPc(entryId: string): Promise<LoadBoardResult> {
  const guard = await guardNimiRuntime({
    feature: 'Load Board from Nimi PC',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    throw new Error('Unable to load board from Nimi PC.');
  }

  reconcileCachedViewKey(resolveNimiScopeViewKey(guard.scope));
  const storage = guard.scope.client.storage;
  const index = await readIndex(storage);
  const entry = index?.entries.find((item) => item.id === entryId);
  if (!entry) {
    return { status: 'not-found' };
  }

  try {
    const snapshot = await readBoardPayload(storage, entry);
    activeSavedBoardId = entry.id;
    notifyCacheListeners();
    return { status: 'loaded', entry, snapshot };
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) {
      return { status: 'not-found' };
    }
    throw error;
  }
}

export async function deleteBoardFromNimiPc(entryId: string): Promise<DeleteBoardResult> {
  const guard = await guardNimiRuntime({
    feature: 'Delete Nimi PC Saved Board',
    action: 'storage',
  });
  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    throw new Error('Unable to delete board from Nimi PC.');
  }

  const viewKey = resolveNimiScopeViewKey(guard.scope);
  reconcileCachedViewKey(viewKey);
  const storage = guard.scope.client.storage;
  const currentIndex = await readIndex(storage);
  const prevEntries = currentIndex?.entries ?? [];
  const target = prevEntries.find((item) => item.id === entryId);
  const remaining = prevEntries.filter((item) => item.id !== entryId);
  const nextIndex = await writeIndex(storage, remaining, currentIndex?.revision ?? 0);

  if (target) {
    if (target.storageKind === 'assets') {
      void storage.assets.remove(target.path).catch(() => undefined);
    } else {
      void storage.removeJson(target.path).catch(() => undefined);
    }
  }

  if (activeSavedBoardId === entryId) {
    activeSavedBoardId = null;
  }

  cachedState = {
    viewKey,
    entries: [...nextIndex.entries],
    revision: nextIndex.revision,
  };
  notifyCacheListeners();

  return {
    status: 'deleted',
    entries: [...nextIndex.entries],
  };
}
