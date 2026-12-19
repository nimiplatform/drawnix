import type {
  NimiLocalAppImageGenerateSpec,
  NimiLocalAppScenarioArtifact,
  NimiLocalAppScenarioJob,
  NimiLocalAppTextMessage,
  NimiLocalAppTextTurnEvent,
} from '@nimiplatform/sdk/app';
import type { NimiAppScope, NimiRequireRuntimeReason } from '@nimiplatform/app-shell';
import { getSelectedElements, type PlaitBoard, type PlaitElement } from '@plait/core';
import {
  guardNimiRuntime,
  ILLUSTRATION_SLOT_ID,
  isNimiConnectionRequiredResult,
  MAIN_SLOT_ID,
  registerActiveNimiOperation,
} from './runtime';

export type CanvasDiagramMode = 'mindmap' | 'flowchart' | 'expand' | 'summarize';
export type IllustrationAspectRatio = '16:9' | '1:1' | '4:3';

export interface StreamCanvasDiagramInput {
  readonly mode: CanvasDiagramMode;
  readonly prompt: string;
  readonly canvasContext?: string;
  readonly language?: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (accumulatedText: string, chunk: string) => void;
}

export type StreamCanvasDiagramResult =
  | {
      readonly status: 'completed';
      readonly rawText: string;
      readonly cleanedOutput: string;
    }
  | {
      readonly status: 'connection-required';
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    }
  | {
      readonly status: 'cancelled';
      readonly partialText: string;
    }
  | {
      readonly status: 'error';
      readonly message: string;
      readonly partialText: string;
    };

export interface IllustrationProgress {
  readonly status: NimiLocalAppScenarioJob['status'];
  readonly progressPercent: number;
  readonly currentStep: number;
  readonly totalSteps: number;
}

export interface GenerateBoardIllustrationInput {
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly aspectRatio?: IllustrationAspectRatio;
  readonly style?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: IllustrationProgress) => void;
}

export type GenerateBoardIllustrationResult =
  | {
      readonly status: 'completed';
      readonly bytes: Uint8Array;
      readonly mimeType: string;
      readonly width: number;
      readonly height: number;
      readonly jobId: string;
      readonly artifactId: string;
    }
  | {
      readonly status: 'connection-required';
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    }
  | {
      readonly status: 'cancelled';
    }
  | {
      readonly status: 'error';
      readonly message: string;
    };

const TERMINAL_JOB_STATUSES = new Set<NimiLocalAppScenarioJob['status']>([
  'completed',
  'failed',
  'canceled',
  'timeout',
]);

// ── Canvas text extraction for Expand / Summarize ───────────────────────────

function extractSlateText(node: unknown): string {
  if (!node || typeof node !== 'object') {
    return '';
  }
  const obj = node as { text?: unknown; children?: unknown };
  if (typeof obj.text === 'string') {
    return obj.text;
  }
  if (Array.isArray(obj.children)) {
    return obj.children
      .map((child) => extractSlateText(child))
      .filter((part) => part.length > 0)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function collectElementLines(element: PlaitElement, depth: number, out: string[]): void {
  const indent = '  '.repeat(Math.min(depth, 5));
  const record = element as Record<string, unknown>;

  let label = '';
  if (record.data && typeof record.data === 'object') {
    const data = record.data as { topic?: unknown };
    if (data.topic) {
      label = extractSlateText(data.topic);
    }
  }
  if (!label && record.text) {
    label = extractSlateText(record.text);
  }
  if (!label && Array.isArray(record.texts)) {
    label = record.texts
      .map((item) => extractSlateText((item as { text?: unknown })?.text ?? item))
      .filter(Boolean)
      .join(' / ');
  }

  if (label) {
    out.push(`${indent}- ${label}`);
  }

  if (Array.isArray(record.children)) {
    for (const child of record.children) {
      if (child && typeof child === 'object') {
        collectElementLines(child as PlaitElement, label ? depth + 1 : depth, out);
      }
    }
  }
}

export interface CanvasSelectionContext {
  readonly selectedCount: number;
  readonly totalElementCount: number;
  readonly summaryText: string;
}

export function extractCanvasContext(board: PlaitBoard | null): CanvasSelectionContext {
  if (!board) {
    return { selectedCount: 0, totalElementCount: 0, summaryText: '' };
  }
  let selected: PlaitElement[] = [];
  try {
    selected = getSelectedElements(board);
  } catch {
    selected = [];
  }
  const sourceElements = selected.length > 0 ? selected : (board.children ?? []);
  const lines: string[] = [];
  for (const element of sourceElements) {
    collectElementLines(element, 0, lines);
    if (lines.length >= 60) {
      break;
    }
  }
  return {
    selectedCount: selected.length,
    totalElementCount: board.children?.length ?? 0,
    summaryText: lines.slice(0, 60).join('\n'),
  };
}

// ── Output sanitizers ───────────────────────────────────────────────────────

/**
 * Strips markdown code fences and preamble so output feeds cleanly into
 * `@plait-board/markdown-to-drawnix`.
 */
export function extractMarkdownOutline(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return '';
  }
  const fenced = trimmed.match(/```(?:markdown|md)?\s*\n([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const lines = candidate.split(/\r?\n/);
  const firstHeadingOrBullet = lines.findIndex((line) => /^\s*(#+\s+|[-*+]\s+)/.test(line));
  if (firstHeadingOrBullet > 0) {
    return lines.slice(firstHeadingOrBullet).join('\n').trim();
  }
  return candidate;
}

/**
 * Strips mermaid code fences and extracts a clean Mermaid diagram definition
 * for `@plait-board/mermaid-to-drawnix`.
 */
export function extractMermaidCode(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return '';
  }
  const fenced = trimmed.match(/```(?:mermaid)?\s*\n([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const lines = candidate.split(/\r?\n/);
  const startIdx = lines.findIndex((line) =>
    /^\s*(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|mindmap)\b/i.test(
      line
    )
  );
  if (startIdx >= 0) {
    return lines.slice(startIdx).join('\n').trim();
  }
  return candidate;
}

// ── Prompt construction ─────────────────────────────────────────────────────

export function buildDiagramMessages(input: StreamCanvasDiagramInput): NimiLocalAppTextMessage[] {
  const isZh = input.language === 'zh';
  const langRule = isZh
    ? 'Respond in the same language as the user prompt (default to Simplified Chinese if unclear).'
    : 'Respond in the same language as the user prompt (default to English if unclear).';

  if (input.mode === 'flowchart') {
    const systemPrompt = [
      'You are an expert diagram architect for Drawnix (Plait whiteboard).',
      'Output ONLY a valid Mermaid flowchart (starting with `flowchart TD` or `flowchart LR`), with NO prose explanation and NO markdown code fences.',
      'Use clean short node IDs (A, B, C...) and readable labels inside brackets `A[Label]`, decision diamonds `C{Decision?}`, and clear edge labels `-->|Yes|`.',
      'Avoid unsupported syntax, HTML tags, or unescaped quotes inside labels.',
      langRule,
    ].join('\n');

    const userContent = input.canvasContext
      ? `Current canvas context:\n${input.canvasContext}\n\nRequest:\n${input.prompt}`
      : input.prompt;

    return [
      { role: 'system', text: systemPrompt },
      { role: 'user', text: userContent },
    ];
  }

  if (input.mode === 'expand') {
    const systemPrompt = [
      'You are an expert mind-map facilitator for Drawnix.',
      'Expand the provided canvas nodes into a richer, well-structured Markdown mind map.',
      'Output ONLY clean Markdown starting with a single `# Root Topic` heading followed by nested `- ` bullet points (2-space indentation, 2 to 4 levels deep).',
      'Do NOT include prose commentary or code fences.',
      langRule,
    ].join('\n');

    const userContent = [
      'Existing canvas nodes to expand:',
      input.canvasContext || '(none selected)',
      '',
      input.prompt ? `Expansion direction:\n${input.prompt}` : 'Expand each key branch with concrete sub-topics and actionable details.',
    ].join('\n');

    return [
      { role: 'system', text: systemPrompt },
      { role: 'user', text: userContent },
    ];
  }

  if (input.mode === 'summarize') {
    const systemPrompt = [
      'You are an expert synthesizer for Drawnix.',
      'Distill the provided canvas nodes or notes into a concise executive summary Markdown mind map.',
      'Output ONLY clean Markdown starting with a single `# Summary` heading followed by crisp nested `- ` bullet points (key themes, decisions, and next steps).',
      'Do NOT include prose commentary or code fences.',
      langRule,
    ].join('\n');

    const userContent = [
      'Canvas nodes to summarize:',
      input.canvasContext || '(none selected)',
      '',
      input.prompt ? `Focus / instructions:\n${input.prompt}` : 'Synthesize into a clear structured summary mind map.',
    ].join('\n');

    return [
      { role: 'system', text: systemPrompt },
      { role: 'user', text: userContent },
    ];
  }

  // Default: 'mindmap'
  const systemPrompt = [
    'You are an expert mind-map designer for Drawnix (Plait whiteboard).',
    'Output ONLY clean Markdown ready to convert into a mind map: start with a single `# Central Topic` heading followed by nested `- ` bullet points (2-space indentation, 2 to 4 levels deep).',
    'Keep node labels concise and scannable. Do NOT include explanations or markdown code fences.',
    langRule,
  ].join('\n');

  return [
    { role: 'system', text: systemPrompt },
    { role: 'user', text: input.prompt },
  ];
}

// ── Streaming Text AI (`slotId: "main"`) ────────────────────────────────────

export async function streamCanvasDiagram(
  input: StreamCanvasDiagramInput
): Promise<StreamCanvasDiagramResult> {
  const prompt = input.prompt.trim();
  const hasContext = Boolean(input.canvasContext?.trim());
  if (!prompt && !hasContext) {
    return {
      status: 'error',
      message:
        input.language === 'zh'
          ? '请输入主题、流程描述或先在画布中选择节点。'
          : 'Please enter a topic, process description, or select nodes on the board.',
      partialText: '',
    };
  }

  const feature =
    input.mode === 'flowchart'
      ? 'AI Flowchart Generator'
      : input.mode === 'expand'
        ? 'AI Expand Nodes'
        : input.mode === 'summarize'
          ? 'AI Summarize Nodes'
          : 'AI Mind Map Generator';

  const guard = await guardNimiRuntime({
    feature,
    action: 'ai',
    slotId: MAIN_SLOT_ID,
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    return {
      status: 'error',
      message: 'Unable to access Nimi Runtime.',
      partialText: '',
    };
  }

  const scope = guard.scope;
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled', partialText: '' };
  }

  const messages = buildDiagramMessages({ ...input, prompt });
  let accumulated = '';
  let cancelled = false;
  let cancelStream: (() => Promise<void>) | null = null;

  const triggerCancel = () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    void cancelStream?.().catch(() => undefined);
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener('abort', onScopeAbort, { once: true });
  input.signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    const stream = await scope.client.ai.text.streamTurn({
      selection: { slotId: MAIN_SLOT_ID },
      messages,
      temperature: input.mode === 'flowchart' ? 0.3 : 0.6,
    });
    cancelStream = () => stream.cancel();

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      await stream.cancel().catch(() => undefined);
      return { status: 'cancelled', partialText: accumulated };
    }

    let failureMessage: string | null = null;

    try {
      for await (const event of stream as AsyncIterable<NimiLocalAppTextTurnEvent>) {
        if (cancelled || input.signal?.aborted || scope.signal.aborted) {
          await stream.cancel().catch(() => undefined);
          return { status: 'cancelled', partialText: accumulated };
        }
        if (event.type === 'delta' && event.text) {
          accumulated += event.text;
          input.onDelta?.(accumulated, event.text);
        } else if (event.type === 'failed') {
          failureMessage =
            event.actionHint ||
            event.reasonCode ||
            (input.language === 'zh' ? 'AI 生成失败，请稍后重试。' : 'AI generation failed.');
          break;
        } else if (event.type === 'completed') {
          break;
        }
      }
    } finally {
      if (cancelled) {
        await stream.cancel().catch(() => undefined);
      }
    }

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { status: 'cancelled', partialText: accumulated };
    }

    if (failureMessage) {
      return { status: 'error', message: failureMessage, partialText: accumulated };
    }

    const cleanedOutput =
      input.mode === 'flowchart'
        ? extractMermaidCode(accumulated)
        : extractMarkdownOutline(accumulated);

    return {
      status: 'completed',
      rawText: accumulated,
      cleanedOutput,
    };
  } catch (error) {
    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { status: 'cancelled', partialText: accumulated };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'error', message, partialText: accumulated };
  } finally {
    unregister();
    scope.signal.removeEventListener('abort', onScopeAbort);
    input.signal?.removeEventListener('abort', onCallerAbort);
  }
}

// ── Optional AI Board Illustration (`slotId: "illustration"`) ───────────────

interface ImageSlotCapabilities {
  readonly supportedAspectRatios: readonly string[];
  readonly supportedSizes: readonly string[];
  readonly supportsNegativePrompt?: boolean;
}

interface ResolvedImageSlotProfile {
  readonly imageCaps: ImageSlotCapabilities | null;
  readonly resourceKind: 'local' | 'cloud' | 'external' | null;
}

const ALIGNED_RATIO_SIZES: Readonly<Record<string, string>> = {
  '1:1': '1024x1024',
  '16:9': '1344x768',
  '9:16': '768x1344',
  '4:3': '1152x896',
  '3:4': '896x1152',
};

function parseAspectRatio(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return width / height;
}

function parsePixelSize(
  value: string
): { readonly width: number; readonly height: number; readonly raw: string } | null {
  const match = /^(\d+)x(\d+)$/i.exec(value.trim());
  if (!match) {
    return null;
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height, raw: `${width}x${height}` };
}

function pickAspectRatio(supported: readonly string[], requested: string): string | null {
  const trimmed = requested.trim();
  if (!trimmed || supported.length === 0) {
    return null;
  }
  const exact = supported.find((ratio) => ratio.trim() === trimmed);
  if (exact) {
    return exact.trim();
  }
  const target = parseAspectRatio(trimmed);
  if (target === null) {
    return supported[0]?.trim() || null;
  }
  let best: string | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const ratio = parseAspectRatio(candidate);
    if (ratio === null) {
      continue;
    }
    const diff = Math.abs(Math.log(ratio / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = candidate.trim();
    }
  }
  return best ?? supported[0]?.trim() ?? null;
}

function pickPixelSizeForRatio(
  supportedSizes: readonly string[],
  requestedRatio: string
): string | null {
  const pixelSizes = supportedSizes
    .map(parsePixelSize)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (pixelSizes.length === 0) {
    return null;
  }
  const preferred = ALIGNED_RATIO_SIZES[requestedRatio];
  if (preferred) {
    const exact = pixelSizes.find((entry) => entry.raw === preferred);
    if (exact) {
      return exact.raw;
    }
  }
  const target = parseAspectRatio(requestedRatio);
  if (target === null) {
    return pixelSizes[0].raw;
  }
  let best = pixelSizes[0];
  let bestDiff = Math.abs(Math.log(best.width / best.height / target));
  for (let i = 1; i < pixelSizes.length; i += 1) {
    const entry = pixelSizes[i];
    const diff = Math.abs(Math.log(entry.width / entry.height / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = entry;
    }
  }
  return best.raw;
}

async function readImageSlotProfile(
  scope: NimiAppScope,
  slotId: string
): Promise<ResolvedImageSlotProfile> {
  if (typeof scope.client.aiConfig?.get !== 'function') {
    return { imageCaps: null, resourceKind: null };
  }
  try {
    const snapshot = await scope.client.aiConfig.get({ slotId });
    const selection =
      snapshot?.effectiveSelections?.find((s) => s.capabilityContract === 'image.generate') ??
      snapshot?.effectiveSelections?.[0];
    const resourceKind = selection?.resource?.oneofKind ?? null;
    const profile =
      selection?.capabilityProfile ??
      (selection?.resource?.oneofKind === 'local'
        ? selection.resource.local?.capabilityProfile
        : selection?.resource?.oneofKind === 'cloud'
          ? selection.resource.cloud?.target?.capabilityProfile
          : selection?.resource?.oneofKind === 'external'
            ? selection.resource.external?.target?.capabilityProfile
            : undefined);
    const imageCaps = profile?.detail?.oneofKind === 'image' ? profile.detail.image : null;
    return { imageCaps, resourceKind };
  } catch {
    return { imageCaps: null, resourceKind: null };
  }
}

function resolveImageDimensions(
  resolved: ResolvedImageSlotProfile,
  requestedRatio: string | undefined
): { readonly size: string; readonly aspectRatio: string } {
  const ratio = requestedRatio?.trim() ?? '';
  if (!ratio) {
    return { size: '', aspectRatio: '' };
  }
  const supportedRatios = resolved.imageCaps?.supportedAspectRatios ?? [];
  if (supportedRatios.length > 0) {
    const matchedRatio = pickAspectRatio(supportedRatios, ratio);
    if (matchedRatio) {
      return { aspectRatio: matchedRatio, size: '' };
    }
  }
  const supportedSizes = resolved.imageCaps?.supportedSizes ?? [];
  const matchedSize = pickPixelSizeForRatio(supportedSizes, ratio);
  if (matchedSize) {
    return { aspectRatio: '', size: matchedSize };
  }
  if (
    supportedSizes.length === 0 &&
    (resolved.resourceKind === 'local' ||
      (resolved.imageCaps !== null && resolved.resourceKind !== 'cloud'))
  ) {
    return { aspectRatio: '', size: ALIGNED_RATIO_SIZES[ratio] ?? '' };
  }
  return { aspectRatio: '', size: '' };
}

function makeSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `drawnix-art-${crypto.randomUUID()}`;
  }
  return `drawnix-art-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export async function generateBoardIllustration(
  input: GenerateBoardIllustrationInput
): Promise<GenerateBoardIllustrationResult> {
  const prompt = input.prompt.trim();
  if (!prompt) {
    return { status: 'error', message: 'Please enter an illustration prompt.' };
  }

  const guard = await guardNimiRuntime({
    feature: 'AI Board Illustration',
    action: 'ai',
    slotId: ILLUSTRATION_SLOT_ID,
  });

  if (!guard.ok) {
    if (isNimiConnectionRequiredResult(guard)) {
      return {
        status: 'connection-required',
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    return {
      status: 'error',
      message: 'Unable to access Nimi Runtime.',
    };
  }

  const scope = guard.scope;
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled' };
  }

  const styleText = (input.style ?? '').trim();
  const finalPrompt = styleText
    ? `${prompt}${/[.!?。！？]$/.test(prompt) ? ' ' : '. '}Style: ${styleText}`
    : prompt;
  const requestedRatio = input.aspectRatio ?? '16:9';
  const slotProfile = await readImageSlotProfile(scope, ILLUSTRATION_SLOT_ID);
  const dimensions = resolveImageDimensions(slotProfile, requestedRatio);
  if (scope.signal.aborted || input.signal?.aborted) {
    return { status: 'cancelled' };
  }

  const spec: NimiLocalAppImageGenerateSpec = {
    type: 'image-generate',
    prompt: finalPrompt,
    negativePrompt:
      slotProfile.imageCaps?.supportsNegativePrompt === false
        ? ''
        : (input.negativePrompt ?? '').trim(),
    n: 1,
    size: dimensions.size,
    aspectRatio: dimensions.aspectRatio,
    quality: '',
    style: '',
    outputFormat: 'png',
  };

  let cancelled = false;
  let activeJobId: string | null = null;
  let cancelSub: (() => Promise<void>) | null = null;

  const triggerCancel = () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    void cancelSub?.().catch(() => undefined);
    if (activeJobId && !scope.signal.aborted) {
      void scope.client.ai.scenarioJobs
        .cancel(activeJobId, 'user_cancelled')
        .catch(() => undefined);
    }
  };

  const unregister = registerActiveNimiOperation(triggerCancel);
  const onScopeAbort = () => triggerCancel();
  const onCallerAbort = () => triggerCancel();
  scope.signal.addEventListener('abort', onScopeAbort, { once: true });
  input.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const report = (job: NimiLocalAppScenarioJob) => {
    input.onProgress?.({
      status: job.status,
      progressPercent: job.progressPercent,
      currentStep: job.progressCurrentStep,
      totalSteps: job.progressTotalSteps,
    });
  };

  try {
    const submitted = await scope.client.ai.scenarioJobs.submit(spec, {
      selection: { slotId: ILLUSTRATION_SLOT_ID },
      clientSubmissionId: makeSubmissionId(),
    });
    let job = submitted.job;
    activeJobId = job.jobId;
    report(job);

    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      triggerCancel();
      return { status: 'cancelled' };
    }

    if (!TERMINAL_JOB_STATUSES.has(job.status)) {
      const subscription = await scope.client.ai.scenarioJobs.subscribe(job.jobId);
      cancelSub = () => subscription.cancel();
      try {
        for await (const event of subscription) {
          if (cancelled || input.signal?.aborted || scope.signal.aborted) {
            await subscription.cancel().catch(() => undefined);
            return { status: 'cancelled' };
          }
          job = event.job;
          report(job);
          if (TERMINAL_JOB_STATUSES.has(job.status)) {
            break;
          }
        }
      } finally {
        await subscription.cancel().catch(() => undefined);
      }

      if (!TERMINAL_JOB_STATUSES.has(job.status) && !cancelled) {
        const latest = await scope.client.ai.scenarioJobs.get(job.jobId);
        job = latest.job;
        report(job);
      }
    }

    if (cancelled || job.status === 'canceled') {
      return { status: 'cancelled' };
    }
    if (job.status !== 'completed') {
      return {
        status: 'error',
        message:
          job.reasonDetail ||
          `Illustration generation ended with status: ${job.status} (${job.reasonCode || 'unknown'})`,
      };
    }

    let primary: NimiLocalAppScenarioArtifact | undefined =
      job.artifacts.find((a) => a.artifactRole === 'primary') ?? job.artifacts[0];
    if (!primary) {
      const refreshed = await scope.client.ai.scenarioJobs.get(job.jobId);
      primary =
        refreshed.job.artifacts.find((a) => a.artifactRole === 'primary') ??
        refreshed.job.artifacts[0];
    }
    if (!primary) {
      return {
        status: 'error',
        message: 'Illustration job completed without returning an image artifact.',
      };
    }

    let bytes = primary.bytes;
    let mimeType = primary.mimeType || 'image/png';
    if (!bytes || bytes.byteLength === 0) {
      const read = await scope.client.ai.artifacts.read(primary.artifactId);
      bytes = read.bytes;
      mimeType = read.mimeType || mimeType;
    }

    return {
      status: 'completed',
      bytes,
      mimeType,
      width: primary.width,
      height: primary.height,
      jobId: job.jobId,
      artifactId: primary.artifactId,
    };
  } catch (error) {
    if (cancelled || input.signal?.aborted || scope.signal.aborted) {
      return { status: 'cancelled' };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'error', message };
  } finally {
    unregister();
    scope.signal.removeEventListener('abort', onScopeAbort);
    input.signal?.removeEventListener('abort', onCallerAbort);
  }
}
