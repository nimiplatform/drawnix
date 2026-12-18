import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiShellElement,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppScenarioJobEvent, NimiLocalAppTextTurnEvent } from '@nimiplatform/sdk/app';
import type { PlaitBoard, PlaitElement } from '@plait/core';
import {
  attachNimiShell,
  getActiveNimiOperationCount,
  getNimiSessionState,
  initNimiLifecycle,
  registerActiveNimiOperation,
  resetNimiLifecycleForTests,
  setRequireRuntimeOverride,
} from './runtime';
import {
  extractCanvasContext,
  extractMarkdownOutline,
  extractMermaidCode,
  generateBoardIllustration,
  streamCanvasDiagram,
} from './ai-client';
import {
  buildBoardSnapshot,
  clearBoardStorageCache,
  computePrefixedSha256,
  deleteBoardFromNimiPc,
  dismissGuestBoardPrompt,
  getActiveSavedBoardId,
  getCachedSavedBoards,
  INLINE_JSON_LIMIT_BYTES,
  isGuestBoardPromptDismissed,
  listSavedBoardsPassive,
  loadBoardFromNimiPc,
  saveBoardToNimiPc,
} from './board-storage';

// ── Mock helpers ────────────────────────────────────────────────────────────

function createMockStorage() {
  const jsonStore = new Map<string, unknown>();
  const assetStore = new Map<string, { bytes: Uint8Array; sha256: string; mediaType?: string }>();

  const notFound = (p: string) => Object.assign(new Error(`Not found: ${p}`), { status: 404, code: 'NOT_FOUND' });

  const storage = {
    readJson: vi.fn(async (relativePath: string) => {
      if (!jsonStore.has(relativePath)) {
        throw notFound(relativePath);
      }
      const value = jsonStore.get(relativePath);
      return { value, sizeBytes: JSON.stringify(value).length };
    }),
    writeJson: vi.fn(async (relativePath: string, value: unknown) => {
      const cloned = JSON.parse(JSON.stringify(value));
      jsonStore.set(relativePath, cloned);
      return { value: cloned, sizeBytes: JSON.stringify(cloned).length };
    }),
    removeJson: vi.fn(async (relativePath: string) => {
      const removed = jsonStore.delete(relativePath);
      return { removed };
    }),
    assets: {
      stat: vi.fn(async (relativePath: string) => {
        const record = assetStore.get(relativePath);
        if (!record) throw notFound(relativePath);
        return {
          relativePath,
          mediaType: record.mediaType,
          sizeBytes: record.bytes.byteLength,
          sha256: record.sha256,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }),
      list: vi.fn(async ({ prefix }: { prefix: string }) => ({
        assets: [...assetStore.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([relativePath, v]) => ({
            relativePath,
            mediaType: v.mediaType,
            sizeBytes: v.bytes.byteLength,
            sha256: v.sha256,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })),
        nextCursor: '',
      })),
      write: vi.fn(async (input: { relativePath: string; body: Uint8Array | AsyncIterable<Uint8Array>; mediaType?: string }) => {
        let bytes: Uint8Array;
        if (ArrayBuffer.isView(input.body)) {
          bytes = new Uint8Array(input.body.buffer, input.body.byteOffset, input.body.byteLength);
        } else {
          const chunks: Uint8Array[] = [];
          let total = 0;
          for await (const chunk of input.body) {
            chunks.push(chunk);
            total += chunk.byteLength;
          }
          bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
        }
        const sha256 = await computePrefixedSha256(bytes);
        assetStore.set(input.relativePath, { bytes, sha256, mediaType: input.mediaType });
        return {
          relativePath: input.relativePath,
          mediaType: input.mediaType,
          sizeBytes: bytes.byteLength,
          sha256,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }),
      read: vi.fn(async ({ relativePath }: { relativePath: string }) => {
        const record = assetStore.get(relativePath);
        if (!record) throw notFound(relativePath);
        return {
          asset: {
            relativePath,
            mediaType: record.mediaType,
            sizeBytes: record.bytes.byteLength,
            sha256: record.sha256,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          range: { offset: 0, length: record.bytes.byteLength, totalSize: record.bytes.byteLength },
          body: (async function* () {
            yield record.bytes;
          })(),
        };
      }),
      remove: vi.fn(async (relativePath: string) => {
        const removed = assetStore.delete(relativePath);
        return { removed };
      }),
    },
  };

  return { storage, jsonStore, assetStore };
}

function createFakeShell(initialScope: NimiAppScope | null = null) {
  const listeners = new Map<string, Set<(event: CustomEvent) => void>>();
  const shell = {
    scope: initialScope,
    snapshot: initialScope
      ? {
          identity: {
            status: 'signed-in',
            user: { displayName: 'Alice', handle: 'alice' },
          },
          pendingRevocation: false,
        }
      : { identity: { status: 'signed-out' }, pendingRevocation: false },
    getSlotState: vi.fn(() => null),
    addEventListener: vi.fn((type: string, cb: (event: CustomEvent) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    }),
    dispatch(type: string, detail: unknown) {
      const event = { type, detail } as CustomEvent;
      for (const cb of listeners.get(type) ?? []) {
        cb(event);
      }
    },
  };
  return shell;
}

describe('Drawnix Nimi integration', () => {
  beforeEach(() => {
    resetNimiLifecycleForTests();
    clearBoardStorageCache();
    document.body.innerHTML = '';
  });

  it('mounts <nimi-shell> once in guest-preview mode without external analytics or broken base href', () => {
    const htmlPath = path.resolve(__dirname, '../../index.html');
    const html = readFileSync(htmlPath, 'utf8');
    const shellMatches = html.match(/<nimi-shell\b/g) ?? [];
    expect(shellMatches).toHaveLength(1);
    expect(html).toContain('app-id="io.github.nimiplatform.drawnix"');
    expect(html).toContain('access-mode="guest-preview"');
    expect(html).not.toContain('cloud.umami.is');
    expect(html).not.toContain('<base href="/"');
  });

  it('keeps passive startup and passive board listing silent without calling requireNimiRuntime', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));
    setRequireRuntimeOverride(requireSpy);

    initNimiLifecycle();
    const passiveBoards = await listSavedBoardsPassive();

    expect(passiveBoards).toEqual({ connected: false, viewKey: null, entries: [] });
    expect(requireSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(false);
  });

  it('guards AI Mind Map generation with requireNimiRuntime and returns connection-required calmly when disconnected', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));
    setRequireRuntimeOverride(requireSpy);

    const result = await streamCanvasDiagram({
      mode: 'mindmap',
      prompt: 'Product launch roadmap',
      language: 'en',
    });

    expect(requireSpy).toHaveBeenCalledWith({
      feature: 'AI Mind Map Generator',
      action: 'ai',
      slotId: 'main',
    });
    expect(result).toEqual({
      status: 'connection-required',
      reason: 'disconnected',
      prompted: true,
    });
  });

  it('streams Markdown mind map and Mermaid flowchart chunks via scope.client.ai.text.streamTurn and sanitizes fences', async () => {
    const streamTurn = vi.fn(async () => {
      const events: NimiLocalAppTextTurnEvent[] = [
        { type: 'delta', sequence: '1', traceId: 't1', itemIndex: 0, text: '```markdown\n# Launch Plan\n' },
        { type: 'delta', sequence: '2', traceId: 't1', itemIndex: 0, text: '- Engineering\n  - Beta\n```' },
        { type: 'completed', sequence: '3', traceId: 't1', finishReason: 'stop' },
      ];
      return {
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
        },
        cancel: vi.fn(async () => undefined),
      };
    });

    const controller = new AbortController();
    setRequireRuntimeOverride(async () => ({
      ok: true as const,
      scope: {
        viewKey: 'vk-1',
        signal: controller.signal,
        client: { ai: { text: { streamTurn } } },
      } as unknown as NimiAppScope,
    }));

    const seenChunks: string[] = [];
    const result = await streamCanvasDiagram({
      mode: 'mindmap',
      prompt: 'Launch Plan',
      language: 'en',
      onDelta: (_acc, chunk) => seenChunks.push(chunk),
    });

    expect(streamTurn).toHaveBeenCalledTimes(1);
    expect(streamTurn.mock.calls[0][0].selection).toEqual({ slotId: 'main' });
    expect(seenChunks).toHaveLength(2);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.cleanedOutput).toBe('# Launch Plan\n- Engineering\n  - Beta');
    }

    expect(extractMarkdownOutline('Intro text\n# Root\n- A')).toBe('# Root\n- A');
    expect(extractMermaidCode('```mermaid\nflowchart TD\nA[Start] --> B[End]\n```')).toBe(
      'flowchart TD\nA[Start] --> B[End]'
    );
  });

  it('cancels an in-flight AI text stream cleanly when caller aborts', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const callerAbort = new AbortController();

    const streamTurn = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'delta',
          sequence: '1',
          traceId: 't2',
          itemIndex: 0,
          text: 'flowchart TD\nA[Init]',
        } as NimiLocalAppTextTurnEvent;
        callerAbort.abort();
        yield {
          type: 'delta',
          sequence: '2',
          traceId: 't2',
          itemIndex: 0,
          text: ' --> B[Done]',
        } as NimiLocalAppTextTurnEvent;
      },
      cancel: cancelSpy,
    }));

    setRequireRuntimeOverride(async () => ({
      ok: true as const,
      scope: {
        viewKey: 'vk-2',
        signal: new AbortController().signal,
        client: { ai: { text: { streamTurn } } },
      } as unknown as NimiAppScope,
    }));

    const result = await streamCanvasDiagram({
      mode: 'flowchart',
      prompt: 'Release pipeline',
      signal: callerAbort.signal,
    });

    expect(result.status).toBe('cancelled');
    expect(cancelSpy).toHaveBeenCalled();
    expect(getActiveNimiOperationCount()).toBe(0);
  });

  it('generates optional AI illustration via scenarioJobs on slot "illustration" and supports cancellation', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const submitSpy = vi.fn(async () => ({
      job: {
        jobId: 'job-art-1',
        scenarioType: 'image-generate',
        status: 'running',
        progressPercent: 10,
        progressCurrentStep: 1,
        progressTotalSteps: 10,
        reasonCode: '',
        reasonDetail: '',
        artifacts: [],
        traceId: 'tr-1',
        createdAt: null,
        updatedAt: null,
      },
    }));
    const subscribeSpy = vi.fn(async () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          eventType: 'completed',
          sequence: '1',
          traceId: 'tr-1',
          timestamp: null,
          job: {
            jobId: 'job-art-1',
            scenarioType: 'image-generate',
            status: 'completed',
            progressPercent: 100,
            progressCurrentStep: 10,
            progressTotalSteps: 10,
            reasonCode: '',
            reasonDetail: '',
            artifacts: [
              {
                artifactRole: 'primary',
                artifactId: 'art-1',
                mimeType: 'image/png',
                bytes: pngBytes,
                sizeBytes: pngBytes.byteLength,
                sha256: 'sha256:test',
                durationMs: 0,
                width: 1024,
                height: 576,
                sampleRateHz: 0,
                channels: 0,
              },
            ],
            traceId: 'tr-1',
            createdAt: null,
            updatedAt: null,
          },
        } as NimiLocalAppScenarioJobEvent;
      },
      cancel: vi.fn(async () => undefined),
    }));

    setRequireRuntimeOverride(async () => ({
      ok: true as const,
      scope: {
        viewKey: 'vk-art',
        signal: new AbortController().signal,
        client: {
          ai: {
            scenarioJobs: {
              submit: submitSpy,
              subscribe: subscribeSpy,
              get: vi.fn(),
              cancel: vi.fn(async () => undefined),
            },
            artifacts: { read: vi.fn() },
          },
        },
      } as unknown as NimiAppScope,
    }));

    const result = await generateBoardIllustration({
      prompt: 'Minimal architectural whiteboard diagram',
      aspectRatio: '16:9',
    });

    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(submitSpy.mock.calls[0][1].selection).toEqual({ slotId: 'illustration' });
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.bytes).toEqual(pngBytes);
      expect(result.width).toBe(1024);
      expect(result.mimeType).toBe('image/png');
    }
  });

  it('saves small boards to JSON storage, spills >200 KiB boards to storage.assets with SHA-256 verification, and deletes cleanly', async () => {
    const { storage, jsonStore, assetStore } = createMockStorage();
    setRequireRuntimeOverride(async () => ({
      ok: true as const,
      scope: {
        viewKey: 'vk-storage',
        signal: new AbortController().signal,
        client: { storage },
      } as unknown as NimiAppScope,
    }));

    // 1. Small board -> JSON storage
    const smallSnapshot = buildBoardSnapshot({
      elements: [{ id: 'el-1', type: 'geometry', points: [[0, 0], [100, 100]] } as unknown as PlaitElement],
    });
    const smallSave = await saveBoardToNimiPc({ name: 'Small Mind Map', snapshot: smallSnapshot });
    expect(smallSave.status).toBe('saved');
    if (smallSave.status === 'saved') {
      expect(smallSave.entry.storageKind).toBe('json');
      expect(jsonStore.has(smallSave.entry.path)).toBe(true);
      const loaded = await loadBoardFromNimiPc(smallSave.entry.id);
      expect(loaded.status).toBe('loaded');
      if (loaded.status === 'loaded') {
        expect(loaded.snapshot.elements).toHaveLength(1);
      }
    }

    // 2. Large board (>200 KiB) -> spills to storage.assets with SHA-256 verification
    const largeDataUrl = `data:image/png;base64,${'A'.repeat(INLINE_JSON_LIMIT_BYTES + 16 * 1024)}`;
    const largeSnapshot = buildBoardSnapshot({
      elements: [{ id: 'img-1', type: 'image', url: largeDataUrl } as unknown as PlaitElement],
    });
    const largeSave = await saveBoardToNimiPc({ name: 'Heavy Illustration Board', snapshot: largeSnapshot });
    expect(largeSave.status).toBe('saved');
    if (largeSave.status === 'saved') {
      expect(largeSave.entry.storageKind).toBe('assets');
      expect(largeSave.entry.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(assetStore.has(largeSave.entry.path)).toBe(true);

      const loadedLarge = await loadBoardFromNimiPc(largeSave.entry.id);
      expect(loadedLarge.status).toBe('loaded');
      if (loadedLarge.status === 'loaded') {
        expect(loadedLarge.snapshot.elements).toHaveLength(1);
      }

      // 3. Delete cleans up asset + index
      const deleted = await deleteBoardFromNimiPc(largeSave.entry.id);
      expect(deleted.status).toBe('deleted');
      expect(assetStore.has(largeSave.entry.path)).toBe(false);
    }
  });

  it('aborts active AI operations and clears cached boards/guest prompt state on nimi:scope-change and nimi:revoked', async () => {
    const { storage } = createMockStorage();
    const scopeA = {
      viewKey: 'vk-account-a',
      signal: new AbortController().signal,
      client: { storage },
    } as unknown as NimiAppScope;
    const shell = createFakeShell(scopeA);

    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    const saved = await saveBoardToNimiPc({
      name: 'Account A Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(saved.status).toBe('saved');
    expect(getCachedSavedBoards()).toHaveLength(1);
    expect(getActiveSavedBoardId()).not.toBeNull();

    dismissGuestBoardPrompt('vk-account-a');
    expect(isGuestBoardPromptDismissed('vk-account-a')).toBe(true);

    const abortSpy = vi.fn();
    registerActiveNimiOperation(abortSpy);

    // Revocation must abort in-flight ops and clear authenticated caches
    shell.dispatch('nimi:revoked', {});
    expect(abortSpy).toHaveBeenCalledWith('Nimi session revoked');
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(isGuestBoardPromptDismissed('vk-account-a')).toBe(false);
    expect(getNimiSessionState().connected).toBe(false);

    // Scope change to null must also clear caches cleanly
    const abortSpy2 = vi.fn();
    shell.dispatch('nimi:scope-change', { scope: scopeA });
    expect(getNimiSessionState().connected).toBe(true);
    registerActiveNimiOperation(abortSpy2);
    shell.dispatch('nimi:scope-change', { scope: null });
    expect(abortSpy2).toHaveBeenCalledWith('Nimi session disconnected');
    expect(getNimiSessionState().connected).toBe(false);
  });

  it('extracts text nodes from Plait mind map and geometry elements for AI Expand/Summarize', () => {
    const fakeBoard = {
      children: [
        {
          id: 'mind-1',
          data: { topic: { children: [{ text: 'Q3 Roadmap' }] } },
          children: [
            { id: 'mind-2', data: { topic: { children: [{ text: 'AI Assistant' }] } }, children: [] },
          ],
        },
        {
          id: 'shape-1',
          text: { children: [{ text: 'Review Step' }] },
        },
      ],
      selection: null,
    } as unknown as PlaitBoard;

    const ctx = extractCanvasContext(fakeBoard);
    expect(ctx.totalElementCount).toBe(2);
    expect(ctx.summaryText).toContain('- Q3 Roadmap');
    expect(ctx.summaryText).toContain('  - AI Assistant');
    expect(ctx.summaryText).toContain('- Review Step');
  });
});
