import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  type NimiAppScope,
  type NimiShellElement,
} from '@nimiplatform/app-shell';
import type {
  NimiLocalAppImageGenerateSpec,
  NimiLocalAppScenarioJobEvent,
  NimiLocalAppTextTurnEvent,
} from '@nimiplatform/sdk/app';
import type { PlaitBoard, PlaitElement } from '@plait/core';
import {
  attachNimiShell,
  getActiveNimiOperationCount,
  getNimiSessionState,
  guardNimiRuntime,
  initNimiLifecycle,
  isSlotReady,
  onNimiSessionCleared,
  registerActiveNimiOperation,
  resetNimiLifecycleForTests,
  setRequireRuntimeOverride,
  subscribeNimiSession,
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
  connectAndListSavedBoards,
  deleteBoardFromNimiPc,
  getActiveSavedBoardId,
  getCachedSavedBoards,
  INLINE_JSON_LIMIT_BYTES,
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
          revoked: false,
          view: { viewKey: initialScope.viewKey, scope: initialScope },
        }
      : { identity: { status: 'signed-out' }, revoked: false, view: null },
    getSlotState: vi.fn((_slotId: string): unknown => null),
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

  it('mounts <nimi-shell> once as an empty sibling in guest-preview mode with non-intrusive dialog chrome', () => {
    const htmlPath = path.resolve(__dirname, '../../index.html');
    const html = readFileSync(htmlPath, 'utf8');
    const shellMatches = html.match(/<nimi-shell\b/g) ?? [];
    expect(shellMatches).toHaveLength(1);
    expect(html).toMatch(/<nimi-shell[\s\S]*?>\s*<\/nimi-shell>/u);
    expect(html).toContain('app-id="io.github.nimiplatform.drawnix"');
    expect(html).toContain('access-mode="guest-preview"');
    expect(html).not.toContain('cloud.umami.is');
    expect(html).not.toContain('<base href="/"');

    const boardsDialogSource = readFileSync(
      path.resolve(__dirname, './NimiSavedBoardsDialog.tsx'),
      'utf8'
    );
    expect(boardsDialogSource).not.toContain('Guest Preview');
    expect(boardsDialogSource).not.toContain('Connected to Nimi PC');
    expect(boardsDialogSource).not.toContain('nimi-guest-isolation-banner');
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

  it('guards AI and Nimi PC storage calls with requireNimiRuntime and returns connection-required calmly when disconnected', async () => {
    const requireSpy = vi.fn(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));
    setRequireRuntimeOverride(requireSpy);

    const aiResult = await streamCanvasDiagram({
      mode: 'mindmap',
      prompt: 'Product launch roadmap',
      language: 'en',
    });

    expect(requireSpy).toHaveBeenCalledWith({
      feature: 'AI Mind Map Generator',
      action: 'ai',
      slotId: 'main',
    });
    expect(aiResult).toEqual({
      status: 'connection-required',
      reason: 'disconnected',
      prompted: true,
    });

    const listResult = await connectAndListSavedBoards();
    expect(listResult).toEqual({
      status: 'connection-required',
      reason: 'disconnected',
      prompted: true,
    });

    const saveResult = await saveBoardToNimiPc({
      name: 'Offline Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(saveResult).toEqual({
      status: 'connection-required',
      reason: 'disconnected',
      prompted: true,
    });
  });

  it('streams Markdown mind map and Mermaid flowchart chunks via scope.client.ai.text.streamTurn and sanitizes fences', async () => {
    const streamTurn = vi.fn(async (_request: { selection: { slotId: string } }) => {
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
    expect(streamTurn.mock.calls[0]?.[0]?.selection).toEqual({ slotId: 'main' });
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
    const submitSpy = vi.fn(
      async (
        _spec: NimiLocalAppImageGenerateSpec,
        _options: { selection: { slotId: string }; clientSubmissionId: string }
      ) => ({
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
      })
    );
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
    expect(submitSpy.mock.calls[0]?.[1]?.selection).toEqual({ slotId: 'illustration' });
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.bytes).toEqual(pngBytes);
      expect(result.width).toBe(1024);
      expect(result.mimeType).toBe('image/png');
    }
  });

  it('resolves local SD vs cloud image.generate capabilities and folds style into prompt', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const completedJob = {
      jobId: 'job-art-cap',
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
          artifactId: 'art-cap-1',
          mimeType: 'image/png',
          bytes: pngBytes,
          sizeBytes: pngBytes.byteLength,
          sha256: 'sha256:cap',
          durationMs: 0,
          width: 1344,
          height: 768,
          sampleRateHz: 0,
          channels: 0,
        },
      ],
      traceId: 'tr-cap',
      createdAt: null,
      updatedAt: null,
    };

    const runWithProfile = async (
      aiConfigSnapshot: unknown,
      input: { aspectRatio?: '16:9' | '1:1' | '4:3'; style?: string }
    ): Promise<NimiLocalAppImageGenerateSpec> => {
      const submitSpy = vi.fn(async (_spec: NimiLocalAppImageGenerateSpec) => ({
        job: completedJob,
      }));
      setRequireRuntimeOverride(async () => ({
        ok: true as const,
        scope: {
          viewKey: 'vk-cap',
          signal: new AbortController().signal,
          client: {
            aiConfig: {
              get: vi.fn(async () => aiConfigSnapshot),
            },
            ai: {
              scenarioJobs: {
                submit: submitSpy,
                subscribe: vi.fn(),
                get: vi.fn(),
                cancel: vi.fn(async () => undefined),
              },
              artifacts: { read: vi.fn() },
            },
          },
        } as unknown as NimiAppScope,
      }));

      const res = await generateBoardIllustration({
        prompt: 'Distributed architecture diagram',
        ...input,
      });
      expect(res.status).toBe('completed');
      const submittedSpec = submitSpy.mock.calls[0]?.[0];
      if (!submittedSpec) {
        throw new Error('Expected submit to be called with image spec');
      }
      return submittedSpec;
    };

    // Local SD: empty supportedAspectRatios -> aspectRatio '', aligned pixel size, style folded into prompt
    const localSnapshot = {
      effectiveSelections: [
        {
          capabilityContract: 'image.generate',
          resource: {
            oneofKind: 'local',
            local: {
              capabilityProfile: {
                detail: {
                  oneofKind: 'image',
                  image: {
                    supportedAspectRatios: [],
                    supportedSizes: [],
                  },
                },
              },
            },
          },
        },
      ],
    };

    const local16x9 = await runWithProfile(localSnapshot, {
      aspectRatio: '16:9',
      style: 'whiteboard sketch',
    });
    expect(local16x9.size).toBe('1344x768');
    expect(local16x9.aspectRatio).toBe('');
    expect(local16x9.style).toBe('');
    expect(local16x9.quality).toBe('');
    expect(local16x9.prompt).toBe('Distributed architecture diagram. Style: whiteboard sketch');

    const local1x1 = await runWithProfile(localSnapshot, { aspectRatio: '1:1' });
    expect(local1x1.size).toBe('1024x1024');
    expect(local1x1.aspectRatio).toBe('');
    expect(local1x1.prompt).toBe('Distributed architecture diagram');

    const local4x3 = await runWithProfile(localSnapshot, { aspectRatio: '4:3' });
    expect(local4x3.size).toBe('1152x896');
    expect(local4x3.aspectRatio).toBe('');

    // Explicit supportedSizes pixel list with empty supportedAspectRatios -> picks closest pixel WxH
    const explicitSizesSpec = await runWithProfile(
      {
        effectiveSelections: [
          {
            capabilityContract: 'image.generate',
            capabilityProfile: {
              detail: {
                oneofKind: 'image',
                image: {
                  supportedAspectRatios: [],
                  supportedSizes: ['1024x1024', '1792x1024'],
                },
              },
            },
          },
        ],
      },
      { aspectRatio: '16:9' }
    );
    expect(explicitSizesSpec.size).toBe('1792x1024');
    expect(explicitSizesSpec.aspectRatio).toBe('');

    // Cloud profile (e.g. Gemini scale-tier sizes + aspect ratios): sends aspectRatio and empty size
    const cloudSnapshot = {
      effectiveSelections: [
        {
          capabilityContract: 'image.generate',
          resource: {
            oneofKind: 'cloud',
            cloud: {
              target: {
                capabilityProfile: {
                  detail: {
                    oneofKind: 'image',
                    image: {
                      supportedAspectRatios: ['1:1', '3:4', '16:9'],
                      supportedSizes: ['1K', '2K', '4K'],
                    },
                  },
                },
              },
            },
          },
        },
      ],
    };

    const cloud16x9 = await runWithProfile(cloudSnapshot, {
      aspectRatio: '16:9',
      style: 'flat vector',
    });
    expect(cloud16x9.aspectRatio).toBe('16:9');
    expect(cloud16x9.size).toBe('');
    expect(cloud16x9.style).toBe('');
    expect(cloud16x9.quality).toBe('');
    expect(cloud16x9.prompt).toBe('Distributed architecture diagram. Style: flat vector');

    const cloudClosest = await runWithProfile(cloudSnapshot, { aspectRatio: '4:3' });
    expect(['1:1', '16:9']).toContain(cloudClosest.aspectRatio);
    expect(cloudClosest.size).toBe('');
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

  it('handles carrier-neutral Nimi storage not-found errors via isNimiStorageNotFoundError and rethrows unexpected errors', async () => {
    const bridgeNotFound = Object.assign(new Error('missing'), { code: 'not-found' });
    const grpcNotFound = Object.assign(new Error('missing'), {
      reasonCode: 'APP_STORAGE_ENTRY_NOT_FOUND',
    });
    const unexpectedError = Object.assign(new Error('disk full'), { code: 'INTERNAL' });

    const readJson = vi
      .fn()
      .mockRejectedValueOnce(bridgeNotFound)
      .mockRejectedValueOnce(grpcNotFound)
      .mockRejectedValueOnce(unexpectedError);

    setRequireRuntimeOverride(async () => ({
      ok: true as const,
      scope: {
        viewKey: 'vk-not-found',
        signal: new AbortController().signal,
        client: { storage: { readJson } },
      } as unknown as NimiAppScope,
    }));

    const first = await connectAndListSavedBoards();
    expect(first).toEqual({ status: 'connected', viewKey: 'vk-not-found', entries: [] });

    const second = await connectAndListSavedBoards();
    expect(second).toEqual({ status: 'connected', viewKey: 'vk-not-found', entries: [] });

    await expect(connectAndListSavedBoards()).rejects.toThrow('disk full');
  });

  it('tracks slot readiness via official isNimiSlotReady helper', () => {
    const shell = createFakeShell(null);
    shell.getSlotState = vi.fn((slotId: string) => {
      if (slotId === 'main') {
        return {
          slotId: 'main',
          modelName: 'qwen3-8b',
          source: 'local',
          posture: 'local-configured',
          ready: true,
        };
      }
      return {
        slotId: 'illustration',
        modelName: '',
        source: 'unset',
        posture: 'unset',
        ready: false,
      };
    });

    attachNimiShell(shell as unknown as NimiShellElement);
    expect(isSlotReady('main')).toBe(true);
    expect(isSlotReady('illustration')).toBe(false);
    expect(getNimiSessionState().slotModels.main?.ready).toBe(true);
    expect(getNimiSessionState().slotModels.illustration?.ready).toBe(false);
  });

  it('preserves user state and caches on transient nimi:scope-change, and clears private caches only on explicit sign-out or revocation', async () => {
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
    const savedBoardId = getActiveSavedBoardId();
    expect(savedBoardId).not.toBeNull();

    const clearSpy = vi.fn();
    const unsubClear = onNimiSessionCleared(clearSpy);

    // 1. Transient disconnect: MUST abort in-flight ops ONLY, preserving cached state, active board ID, and viewKey.
    const transientAbortSpy = vi.fn();
    registerActiveNimiOperation(transientAbortSpy);
    shell.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'vk-account-a',
      retained: true,
      reason: 'transient-disconnect',
    });
    expect(transientAbortSpy).toHaveBeenCalledWith('Nimi session temporarily disconnected');
    expect(clearSpy).not.toHaveBeenCalled();
    expect(getCachedSavedBoards()).toHaveLength(1);
    expect(getActiveSavedBoardId()).toBe(savedBoardId);
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('vk-account-a');

    // Reconnecting to the same account keeps caches intact without firing session clear.
    shell.dispatch('nimi:scope-change', {
      scope: scopeA,
      viewKey: 'vk-account-a',
      retained: false,
      reason: 'connected',
    });
    expect(clearSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getCachedSavedBoards()).toHaveLength(1);

    // 2. Explicit sign-out: aborts in-flight ops and clears private Nimi PC saved-boards list cache.
    const signOutAbortSpy = vi.fn();
    registerActiveNimiOperation(signOutAbortSpy);
    shell.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'signed-out',
    });
    expect(signOutAbortSpy).toHaveBeenCalledWith('Nimi session signed out');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();

    // 3. Explicit revocation via nimi:revoked also aborts ops and clears private caches.
    shell.dispatch('nimi:scope-change', {
      scope: scopeA,
      viewKey: 'vk-account-a',
      retained: false,
      reason: 'connected',
    });
    await saveBoardToNimiPc({
      name: 'Account A Board 2',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(getCachedSavedBoards().length).toBeGreaterThan(0);

    const revokeAbortSpy = vi.fn();
    registerActiveNimiOperation(revokeAbortSpy);
    shell.dispatch('nimi:revoked', {});
    expect(revokeAbortSpy).toHaveBeenCalledWith('Nimi session revoked');
    expect(clearSpy).toHaveBeenCalledTimes(2);
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(getNimiSessionState().connected).toBe(false);

    unsubClear();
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

  it('clears revocation on explicit signed-out, purges private caches on non-retained disconnect, and isolates cross-account viewKey transitions', async () => {
    const storeA = createMockStorage();
    const storeB = createMockStorage();
    const scopeA = {
      viewKey: 'vk-account-a',
      signal: new AbortController().signal,
      client: { storage: storeA.storage },
    } as unknown as NimiAppScope;
    const scopeB = {
      viewKey: 'vk-account-b',
      signal: new AbortController().signal,
      client: { storage: storeB.storage },
    } as unknown as NimiAppScope;

    const shell = createFakeShell(scopeA);
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    const savedA = await saveBoardToNimiPc({
      name: 'Account A Secret Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(savedA.status).toBe('saved');
    expect(getCachedSavedBoards()).toHaveLength(1);
    expect(getActiveSavedBoardId()).not.toBeNull();

    // 1. Non-retained nimi:disconnected (even when manual: false) MUST purge private caches and viewKey.
    shell.dispatch('nimi:disconnected', { manual: false, retained: false });
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(getNimiSessionState().viewKey).toBeNull();

    // 2. Reconnect Account A, save board, revoke via nimi:state-change(revoked), then explicit signed-out clears revocation cleanly.
    shell.dispatch('nimi:scope-change', {
      scope: scopeA,
      viewKey: 'vk-account-a',
      retained: false,
      reason: 'connected',
    });
    await saveBoardToNimiPc({
      name: 'Account A Board Before Revoke',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(getCachedSavedBoards()).toHaveLength(2);

    shell.dispatch('nimi:state-change', {
      snapshot: {
        webView: null,
        pendingRevocation: false,
        view: null,
        identity: { status: 'signed-in', user: { displayName: 'Alice' }, viewKey: 'vk-account-a' },
        runtime: { status: 'disconnected' },
        revoked: true,
      },
    });
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(getNimiSessionState().connected).toBe(false);

    // Explicit signed-out clears revocation lock cleanly so a new account can connect afterwards.
    shell.dispatch('nimi:state-change', {
      snapshot: {
        webView: null,
        pendingRevocation: false,
        view: null,
        identity: { status: 'signed-out' },
        runtime: { status: 'disconnected', reason: 'signed-out' },
        revoked: false,
      },
    });
    shell.dispatch('nimi:scope-change', {
      scope: scopeA,
      viewKey: 'vk-account-a',
      retained: false,
      reason: 'connected',
    });
    await saveBoardToNimiPc({
      name: 'Account A Board Before Switch',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(getCachedSavedBoards()).toHaveLength(3);

    // 3. Cross-account viewKey switch (Account A -> Account B) clears Account A cache and activeSavedBoardId immediately.
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeB }));
    shell.dispatch('nimi:scope-change', {
      scope: scopeB,
      viewKey: 'vk-account-b',
      retained: false,
      reason: 'connected',
    });
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(getNimiSessionState().viewKey).toBe('vk-account-b');

    const listedB = await connectAndListSavedBoards();
    expect(listedB).toEqual({
      status: 'connected',
      viewKey: 'vk-account-b',
      entries: [],
    });
  });

  it('preserves existing canvas nodes, labels, and edges when AI generation is declined or cancelled', async () => {
    const existingElements: PlaitElement[] = [
      {
        id: 'node-root',
        type: 'mindmap',
        data: { topic: { children: [{ text: 'Core Architecture' }] } },
        children: [
          {
            id: 'node-child-1',
            data: { topic: { children: [{ text: 'Canvas Engine' }] } },
            children: [],
          },
        ],
      } as unknown as PlaitElement,
      {
        id: 'edge-1',
        type: 'arrow-line',
        source: { boundId: 'node-root' },
        target: { boundId: 'node-child-1' },
        texts: [{ text: { children: [{ text: 'renders' }] } }],
      } as unknown as PlaitElement,
    ];
    const snapshotBefore = JSON.stringify(existingElements);
    const fakeBoard = {
      children: existingElements,
      selection: null,
    } as unknown as PlaitBoard;

    const ctx = extractCanvasContext(fakeBoard);
    expect(ctx.summaryText).toContain('Core Architecture');
    expect(ctx.summaryText).toContain('renders');

    // Case 1: User declines/cancels Nimi Center sign-in prompt
    setRequireRuntimeOverride(async () => ({
      ok: false as const,
      reason: 'disconnected' as const,
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    }));
    const blocked = await streamCanvasDiagram({
      mode: 'expand',
      prompt: 'Add resilience patterns',
      canvasContext: ctx.summaryText,
      language: 'en',
    });
    expect(blocked.status).toBe('connection-required');
    expect(JSON.stringify(fakeBoard.children)).toBe(snapshotBefore);

    // Case 2: User aborts in-flight AI stream mid-generation
    const abortController = new AbortController();
    setRequireRuntimeOverride(async () => ({
      ok: true as const,
      scope: {
        viewKey: 'vk-cancel-preserve',
        signal: new AbortController().signal,
        client: {
          ai: {
            text: {
              streamTurn: vi.fn(async () => ({
                async *[Symbol.asyncIterator]() {
                  yield {
                    type: 'delta',
                    sequence: '1',
                    traceId: 't-cancel',
                    itemIndex: 0,
                    text: '# Partial Suggestion\n- Uninserted branch',
                  } as NimiLocalAppTextTurnEvent;
                  abortController.abort();
                },
                cancel: vi.fn(async () => undefined),
              })),
            },
          },
        },
      } as unknown as NimiAppScope,
    }));

    const cancelled = await streamCanvasDiagram({
      mode: 'expand',
      prompt: 'Expand architecture',
      canvasContext: ctx.summaryText,
      signal: abortController.signal,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(JSON.stringify(fakeBoard.children)).toBe(snapshotBefore);
  });

  it('clears private data when mounting after revocation without a pending flag or diagnostic', () => {
    const cleared = vi.fn();
    const unsubscribe = onNimiSessionCleared(cleared);
    const shell = createFakeShell();
    shell.snapshot = {
      ...shell.snapshot,
      revoked: true,
    };
    attachNimiShell(shell as unknown as NimiShellElement);
    expect(cleared).toHaveBeenCalledWith('Nimi session revoked');
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().slotModels).toEqual({});
    unsubscribe();
  });

  it('keeps Hosted Web unified viewKey stable across distinct identity/view/scope namespaces without spurious account-switch clears', async () => {
    const { storage } = createMockStorage();
    const identitySignal = new AbortController().signal;
    const scope1 = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: { storage },
    } as unknown as NimiAppScope;

    const shell = createFakeShell(null);
    shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    } as unknown as typeof shell.snapshot;
    attachNimiShell(shell as unknown as NimiShellElement);

    const clearSpy = vi.fn();
    const unsubClear = onNimiSessionCleared(clearSpy);

    const hostedSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', handle: 'alice' },
        viewKey: 'identity-1',
        signal: identitySignal,
      },
      runtime: { status: 'connected', scope: scope1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: scope1 },
    };
    shell.scope = scope1;
    shell.snapshot = hostedSnapshot as unknown as typeof shell.snapshot;
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scope1 }));

    // Hosted Web connect: nimi:scope-change + same-tick nimi:state-change
    shell.dispatch('nimi:scope-change', {
      scope: scope1,
      viewKey: 'web-1-1',
      retained: false,
      reason: 'connected',
    });
    shell.dispatch('nimi:state-change', { snapshot: hostedSnapshot });

    expect(clearSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');

    // guardNimiRuntime + Saved Boards save/list/passive must all resolve to 'web-1-1'
    const guarded = await guardNimiRuntime({ feature: 'AI Mind Map', action: 'ai', slotId: 'main' });
    expect(guarded.ok).toBe(true);
    expect(clearSpy).not.toHaveBeenCalled();

    const saved = await saveBoardToNimiPc({
      name: 'Hosted Web Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(saved.status).toBe('saved');
    const savedId = getActiveSavedBoardId();
    expect(savedId).not.toBeNull();

    const listed = await connectAndListSavedBoards();
    expect(listed.status).toBe('connected');
    if (listed.status === 'connected') {
      expect(listed.viewKey).toBe('web-1-1');
      expect(listed.entries).toHaveLength(1);
    }

    const passive = await listSavedBoardsPassive();
    expect(passive.connected).toBe(true);
    expect(passive.viewKey).toBe('web-1-1');
    expect(passive.entries).toHaveLength(1);
    expect(getActiveSavedBoardId()).toBe(savedId);
    expect(clearSpy).not.toHaveBeenCalled();

    unsubClear();
  });

  it('preserves Hosted Web saved-board cache across retained transient-disconnect (web-1-1), passive listing, and reconnect (connection-2)', async () => {
    const { storage } = createMockStorage();
    const identitySignal = new AbortController().signal;
    const scope1Controller = new AbortController();
    const scope1 = {
      viewKey: 'connection-1',
      signal: scope1Controller.signal,
      client: { storage },
    } as unknown as NimiAppScope;
    const scope2 = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      client: { storage },
    } as unknown as NimiAppScope;

    const shell = createFakeShell(scope1);
    const connectedSnapshot1 = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', handle: 'alice' },
        viewKey: 'identity-1',
        signal: identitySignal,
      },
      runtime: { status: 'connected', scope: scope1 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: scope1 },
    };
    shell.snapshot = connectedSnapshot1 as unknown as typeof shell.snapshot;
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scope1 }));

    const saved = await saveBoardToNimiPc({
      name: 'Resilient Hosted Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(saved.status).toBe('saved');
    const savedId = getActiveSavedBoardId();
    expect(savedId).not.toBeNull();
    expect(getCachedSavedBoards()).toHaveLength(1);

    const clearSpy = vi.fn();
    const unsubClear = onNimiSessionCleared(clearSpy);
    const transientAbortSpy = vi.fn();
    registerActiveNimiOperation(transientAbortSpy);

    // 1. Hosted Web retained transient-disconnect: scope drops, view stays 'web-1-1'
    scope1Controller.abort();
    shell.scope = null;
    const retainedSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: connectedSnapshot1.identity,
      runtime: { status: 'recovering' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: null },
    };
    shell.snapshot = retainedSnapshot as unknown as typeof shell.snapshot;

    shell.dispatch('nimi:disconnected', { manual: false, retained: true });
    shell.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'transient-disconnect',
    });
    shell.dispatch('nimi:state-change', { snapshot: retainedSnapshot });

    expect(transientAbortSpy).toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getCachedSavedBoards()).toHaveLength(1);
    expect(getActiveSavedBoardId()).toBe(savedId);

    // 2. Passive listing & syncFromShell (nimi:ready) while retained must keep cached boards intact
    const passiveWhileRetained = await listSavedBoardsPassive();
    expect(passiveWhileRetained.connected).toBe(false);
    expect(passiveWhileRetained.viewKey).toBe('web-1-1');
    expect(passiveWhileRetained.entries).toHaveLength(1);

    shell.dispatch('nimi:ready', { shell, snapshot: retainedSnapshot });
    expect(clearSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getCachedSavedBoards()).toHaveLength(1);

    // 3. Reconnect with new connection scope ('connection-2') under the same view ('web-1-1')
    shell.scope = scope2;
    const connectedSnapshot2 = {
      webView: null,
      pendingRevocation: false,
      identity: connectedSnapshot1.identity,
      runtime: { status: 'connected', scope: scope2 },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: scope2 },
    };
    shell.snapshot = connectedSnapshot2 as unknown as typeof shell.snapshot;
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scope2 }));

    shell.dispatch('nimi:scope-change', {
      scope: scope2,
      viewKey: 'web-1-1',
      retained: true,
      reason: 'connected',
    });
    shell.dispatch('nimi:state-change', { snapshot: connectedSnapshot2 });

    expect(clearSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('web-1-1');
    expect(getCachedSavedBoards()).toHaveLength(1);
    expect(getActiveSavedBoardId()).toBe(savedId);

    const passiveAfterReconnect = await listSavedBoardsPassive();
    expect(passiveAfterReconnect.connected).toBe(true);
    expect(passiveAfterReconnect.viewKey).toBe('web-1-1');
    expect(passiveAfterReconnect.entries).toHaveLength(1);
    expect(getActiveSavedBoardId()).toBe(savedId);
    expect(clearSpy).not.toHaveBeenCalled();

    unsubClear();
  });

  it('keeps Desktop connect (connection-1) + same-tick nimi:state-change (identity-1) free of spurious clears', async () => {
    const { storage } = createMockStorage();
    const identitySignal = new AbortController().signal;
    const desktopScope = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: { storage },
    } as unknown as NimiAppScope;

    const shell = createFakeShell(null);
    shell.snapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    } as unknown as typeof shell.snapshot;
    attachNimiShell(shell as unknown as NimiShellElement);

    const clearSpy = vi.fn();
    const unsubClear = onNimiSessionCleared(clearSpy);

    const desktopSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Desktop Alice', handle: 'alice' },
        viewKey: 'identity-1',
        signal: identitySignal,
      },
      runtime: { status: 'connected', scope: desktopScope },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: desktopScope.viewKey, scope: desktopScope },
    };
    shell.scope = desktopScope;
    shell.snapshot = desktopSnapshot as unknown as typeof shell.snapshot;
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: desktopScope }));

    shell.dispatch('nimi:scope-change', {
      scope: desktopScope,
      viewKey: 'connection-1',
      retained: false,
      reason: 'connected',
    });
    shell.dispatch('nimi:state-change', { snapshot: desktopSnapshot });

    expect(clearSpy).not.toHaveBeenCalled();
    expect(getNimiSessionState().connected).toBe(true);
    expect(getNimiSessionState().viewKey).toBe('connection-1');

    const saved = await saveBoardToNimiPc({
      name: 'Desktop Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(saved.status).toBe('saved');
    const savedId = getActiveSavedBoardId();

    // Repeat same-tick state-change with distinct identity-1 must remain quiet
    shell.dispatch('nimi:state-change', { snapshot: desktopSnapshot });
    const passive = await listSavedBoardsPassive();
    expect(passive.viewKey).toBe('connection-1');
    expect(passive.entries).toHaveLength(1);
    expect(getActiveSavedBoardId()).toBe(savedId);
    expect(clearSpy).not.toHaveBeenCalled();

    unsubClear();
  });

  it('aborts active operations and clears caches on cross-account Hosted Web switch (web-1-1 -> web-2-1)', async () => {
    const storeA = createMockStorage();
    const storeB = createMockStorage();
    const scopeA = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: { storage: storeA.storage },
    } as unknown as NimiAppScope;
    const scopeB = {
      viewKey: 'connection-2',
      signal: new AbortController().signal,
      client: { storage: storeB.storage },
    } as unknown as NimiAppScope;

    const shell = createFakeShell(scopeA);
    const snapshotA = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', handle: 'alice' },
        viewKey: 'identity-1',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: scopeA },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: scopeA },
    };
    shell.snapshot = snapshotA as unknown as typeof shell.snapshot;
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    await saveBoardToNimiPc({
      name: 'Alice Private Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(getCachedSavedBoards()).toHaveLength(1);
    expect(getActiveSavedBoardId()).not.toBeNull();

    const clearSpy = vi.fn();
    const unsubClear = onNimiSessionCleared(clearSpy);
    const abortOpSpy = vi.fn();
    registerActiveNimiOperation(abortOpSpy);

    const snapshotB = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Bob', handle: 'bob' },
        viewKey: 'identity-2',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: scopeB },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-2-1', scope: scopeB },
    };
    shell.scope = scopeB;
    shell.snapshot = snapshotB as unknown as typeof shell.snapshot;
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeB }));

    shell.dispatch('nimi:scope-change', {
      scope: scopeB,
      viewKey: 'web-2-1',
      retained: false,
      reason: 'connected',
    });
    shell.dispatch('nimi:state-change', { snapshot: snapshotB });

    expect(abortOpSpy).toHaveBeenCalledWith('Nimi account switched');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith('Nimi account switched');
    expect(getCachedSavedBoards()).toHaveLength(0);
    expect(getActiveSavedBoardId()).toBeNull();
    expect(getNimiSessionState().viewKey).toBe('web-2-1');

    const listedB = await connectAndListSavedBoards();
    expect(listedB).toEqual({
      status: 'connected',
      viewKey: 'web-2-1',
      entries: [],
    });

    unsubClear();
  });

  it('clears revocation lock and private state on nimi:state-change-only explicit signed-out after manual-disconnect or revocation without prematurely unlocking same-tick revocations', async () => {
    const { storage } = createMockStorage();
    const scopeA = {
      viewKey: 'connection-1',
      signal: new AbortController().signal,
      client: { storage },
    } as unknown as NimiAppScope;

    const shell = createFakeShell(scopeA);
    shell.getSlotState = vi.fn((slotId: string) =>
      slotId === 'main'
        ? {
            slotId: 'main',
            modelName: 'qwen3-8b',
            source: 'local',
            posture: 'local-configured',
            ready: true,
          }
        : null
    );
    const connectedSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: 'signed-in',
        user: { displayName: 'Alice', handle: 'alice' },
        viewKey: 'identity-1',
        signal: new AbortController().signal,
      },
      runtime: { status: 'connected', scope: scopeA },
      busy: 'none',
      issue: null,
      revoked: false,
      view: { viewKey: 'web-1-1', scope: scopeA },
    };
    shell.snapshot = connectedSnapshot as unknown as typeof shell.snapshot;
    attachNimiShell(shell as unknown as NimiShellElement);
    setRequireRuntimeOverride(async () => ({ ok: true as const, scope: scopeA }));

    await saveBoardToNimiPc({
      name: 'Session Board',
      snapshot: buildBoardSnapshot({ elements: [] }),
    });
    expect(getNimiSessionState().slotModels.main?.ready).toBe(true);

    const clearSpy = vi.fn();
    const unsubClear = onNimiSessionCleared(clearSpy);
    const sessionSnapshots: ReturnType<typeof getNimiSessionState>[] = [];
    const unsubSession = subscribeNimiSession((state) => sessionSnapshots.push(state));

    // Case 1: manual-disconnect (clears active scope/viewKey so hadActiveSession === false)
    // followed by nimi:state-change-only explicit signed-out
    shell.scope = null;
    const manualDisconnectSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: connectedSnapshot.identity,
      runtime: { status: 'disconnected', reason: 'manual-disconnect' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    };
    shell.snapshot = manualDisconnectSnapshot as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:scope-change', {
      scope: null,
      viewKey: null,
      retained: false,
      reason: 'manual-disconnect',
    });
    shell.dispatch('nimi:disconnected', { manual: true, retained: false });
    shell.dispatch('nimi:state-change', { snapshot: manualDisconnectSnapshot });

    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    clearSpy.mockClear();
    sessionSnapshots.length = 0;

    // Now explicit signed-out arrives ONLY via nimi:state-change (no nimi:scope-change)
    const explicitSignedOutSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    };
    shell.snapshot = explicitSignedOutSnapshot as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:state-change', { snapshot: explicitSignedOutSnapshot });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith('Nimi session signed out');
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().accountLabel).toBeNull();
    expect(getNimiSessionState().slotModels).toEqual({});
    expect(sessionSnapshots[sessionSnapshots.length - 1]?.slotModels).toEqual({});

    // Case 2: Reconnect, then same-tick revocation alongside identity.status === 'signed-out'
    // (revoked: true) MUST NOT prematurely unlock revocationCleared!
    shell.scope = scopeA;
    shell.snapshot = connectedSnapshot as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:scope-change', {
      scope: scopeA,
      viewKey: 'web-1-1',
      retained: false,
      reason: 'connected',
    });
    shell.dispatch('nimi:state-change', { snapshot: connectedSnapshot });
    clearSpy.mockClear();

    shell.scope = null;
    const sameTickRevokedSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected', reason: 'signed-out' },
      busy: 'none',
      issue: null,
      revoked: true,
      view: null,
    };
    shell.snapshot = sameTickRevokedSnapshot as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:state-change', { snapshot: sameTickRevokedSnapshot });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith('Nimi session revoked');
    expect(getNimiSessionState().slotModels).toEqual({});

    // Duplicate same-revocation state-change stays locked (does not re-fire)
    shell.dispatch('nimi:state-change', { snapshot: sameTickRevokedSnapshot });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Updated diagnostics on the same revoked session do not clear twice.
    const reasonCodeRevokedSnapshot = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: {
        area: 'runtime',
        message: 'App source paused',
        reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED',
      },
      revoked: true,
      view: null,
    };
    shell.snapshot = reasonCodeRevokedSnapshot as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:state-change', { snapshot: reasonCodeRevokedSnapshot });
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Case 3: Clean nimi:state-change-only explicit signed-out AFTER revocation (even when
    // hadActiveSession === false and runtime.reason is omitted) clears revocationCleared + private state
    const cleanSignedOutAfterRevoke = {
      webView: null,
      pendingRevocation: false,
      identity: { status: 'signed-out' },
      runtime: { status: 'disconnected' },
      busy: 'none',
      issue: null,
      revoked: false,
      view: null,
    };
    shell.snapshot = cleanSignedOutAfterRevoke as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:state-change', { snapshot: cleanSignedOutAfterRevoke });

    expect(clearSpy).toHaveBeenCalledTimes(2);
    expect(clearSpy).toHaveBeenLastCalledWith('Nimi session signed out');
    expect(getNimiSessionState().connected).toBe(false);
    expect(getNimiSessionState().viewKey).toBeNull();
    expect(getNimiSessionState().accountLabel).toBeNull();
    expect(getNimiSessionState().slotModels).toEqual({});

    // Prove revocationCleared was actually reset to false: a subsequent revocation fires again!
    shell.snapshot = sameTickRevokedSnapshot as unknown as typeof shell.snapshot;
    shell.dispatch('nimi:state-change', { snapshot: sameTickRevokedSnapshot });
    expect(clearSpy).toHaveBeenCalledTimes(3);
    expect(clearSpy).toHaveBeenLastCalledWith('Nimi session revoked');

    unsubSession();
    unsubClear();
  });
});
