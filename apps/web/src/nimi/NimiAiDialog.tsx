import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { useBoard } from '@plait-board/react-board';
import {
  getViewportOrigination,
  PlaitBoard,
  PlaitElement,
  PlaitGroupElement,
  Point,
  RectangleClient,
  WritableClipboardOperationType,
} from '@plait/core';
import type { MindElement } from '@plait/mind';
import {
  Dialog,
  DialogContent,
  DialogHeading,
  TTDDialogOutput,
  insertImage,
  useDrawnix,
  useI18n,
} from '@drawnix/drawnix';
import {
  extractCanvasContext,
  generateBoardIllustration,
  streamCanvasDiagram,
  type CanvasDiagramMode,
  type IllustrationAspectRatio,
  type IllustrationProgress,
} from './ai-client';
import { ILLUSTRATION_SLOT_ID, MAIN_SLOT_ID, onNimiSessionCleared } from './runtime';
import { NimiSparklesIcon } from './NimiIcons';
import './nimi-dialogs.scss';

type AiTab = 'mindmap' | 'flowchart' | 'illustration';

export interface NimiAiDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: HTMLElement | null;
}

interface GeneratedImageState {
  url: string;
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
}

export function NimiAiDialog({ open, onOpenChange, container }: NimiAiDialogProps) {
  const board = useBoard();
  const { showToast } = useDrawnix();
  const { language } = useI18n();
  const isZh = language === 'zh';

  const [activeTab, setActiveTab] = useState<AiTab>('mindmap');

  // Text generation state (Mind Map & Flowchart)
  const [mindmapPrompt, setMindmapPrompt] = useState('');
  const [mindmapCode, setMindmapCode] = useState('');
  const [mindmapElements, setMindmapElements] = useState<PlaitElement[]>([]);
  const [mindmapParseError, setMindmapParseError] = useState<Error | null>(null);
  const [markdownLibLoaded, setMarkdownLibLoaded] = useState(false);

  const [flowchartPrompt, setFlowchartPrompt] = useState('');
  const [flowchartCode, setFlowchartCode] = useState('');
  const [flowchartElements, setFlowchartElements] = useState<PlaitElement[]>([]);
  const [flowchartParseError, setFlowchartParseError] = useState<Error | null>(null);
  const [mermaidLibLoaded, setMermaidLibLoaded] = useState(false);

  const [streaming, setStreaming] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiStatusNote, setAiStatusNote] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Illustration generation state
  const [artPrompt, setArtPrompt] = useState('');
  const [artStyle, setArtStyle] = useState('');
  const [artAspect, setArtAspect] = useState<IllustrationAspectRatio>('16:9');
  const [artGenerating, setArtGenerating] = useState(false);
  const [artProgress, setArtProgress] = useState<IllustrationProgress | null>(null);
  const [artImage, setArtImage] = useState<GeneratedImageState | null>(null);
  const [artError, setArtError] = useState<string | null>(null);
  const artAbortRef = useRef<AbortController | null>(null);
  const artUrlRef = useRef<string | null>(null);

  // Canvas selection summary refreshed whenever dialog opens
  const [canvasContext, setCanvasContext] = useState(() => extractCanvasContext(null));

  useEffect(() => {
    if (open) {
      setCanvasContext(extractCanvasContext(board));
      setAiError(null);
      setAiStatusNote(null);
      setArtError(null);
    } else {
      abortRef.current?.abort();
      artAbortRef.current?.abort();
    }
  }, [open, board]);

  // Revoke generated illustration URL on session clear or unmount
  const clearArtPreview = () => {
    if (artUrlRef.current) {
      URL.revokeObjectURL(artUrlRef.current);
      artUrlRef.current = null;
    }
    setArtImage(null);
    setArtProgress(null);
  };

  useEffect(() => {
    const unsubscribe = onNimiSessionCleared(() => {
      abortRef.current?.abort();
      artAbortRef.current?.abort();
      setStreaming(false);
      setArtGenerating(false);
      clearArtPreview();
    });
    return () => {
      unsubscribe();
      abortRef.current?.abort();
      artAbortRef.current?.abort();
      if (artUrlRef.current) {
        URL.revokeObjectURL(artUrlRef.current);
        artUrlRef.current = null;
      }
    };
  }, []);

  // Deferred conversion: Markdown -> Drawnix Mind Map preview
  const deferredMindmap = useDeferredValue(mindmapCode.trim());
  useEffect(() => {
    if (!open || !deferredMindmap) {
      setMindmapElements([]);
      setMindmapParseError(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const mod = await import('@plait-board/markdown-to-drawnix');
        if (cancelled) {
          return;
        }
        setMarkdownLibLoaded(true);
        let mind: MindElement;
        try {
          mind = mod.parseMarkdownToDrawnix(deferredMindmap);
        } catch {
          mind = mod.parseMarkdownToDrawnix(deferredMindmap.replace(/"/g, "'"));
        }
        if (mind) {
          mind.points = [[0, 0]];
          setMindmapElements([mind]);
          setMindmapParseError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setMindmapParseError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, deferredMindmap]);

  // Deferred conversion: Mermaid -> Drawnix Flowchart preview
  const deferredFlowchart = useDeferredValue(flowchartCode.trim());
  useEffect(() => {
    if (!open || !deferredFlowchart) {
      setFlowchartElements([]);
      setFlowchartParseError(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const mod = await import('@plait-board/mermaid-to-drawnix');
        if (cancelled) {
          return;
        }
        setMermaidLibLoaded(true);
        let result;
        try {
          result = await mod.parseMermaidToDrawnix(deferredFlowchart);
        } catch {
          result = await mod.parseMermaidToDrawnix(deferredFlowchart.replace(/"/g, "'"));
        }
        if (!cancelled) {
          setFlowchartElements(result.elements ?? []);
          setFlowchartParseError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setFlowchartParseError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, deferredFlowchart]);

  const handleStopTextStream = () => {
    abortRef.current?.abort();
  };

  const handleGenerateDiagram = async (mode: CanvasDiagramMode) => {
    if (streaming) {
      return;
    }
    const isFlow = mode === 'flowchart';
    const rawPrompt = isFlow ? flowchartPrompt : mindmapPrompt;
    const latestContext = extractCanvasContext(board);
    setCanvasContext(latestContext);

    if (
      !rawPrompt.trim() &&
      !((mode === 'expand' || mode === 'summarize') && latestContext.summaryText)
    ) {
      setAiError(
        isZh
          ? '请先输入主题或描述，或在画布上选中节点后再使用扩写/总结。'
          : 'Enter a topic or description first, or select nodes on the board to expand/summarize.'
      );
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    setAiError(null);
    setAiStatusNote(null);

    if (isFlow) {
      setFlowchartCode('');
    } else {
      setMindmapCode('');
    }

    try {
      const result = await streamCanvasDiagram({
        mode,
        prompt: rawPrompt,
        canvasContext:
          mode === 'expand' || mode === 'summarize' ? latestContext.summaryText : undefined,
        language,
        signal: controller.signal,
        onDelta: (accumulated) => {
          if (isFlow) {
            setFlowchartCode(accumulated);
          } else {
            setMindmapCode(accumulated);
          }
        },
      });

      if (result.status === 'connection-required') {
        // `<nimi-shell>` slides out contextual Nimi Center drawer; stay calm without noisy error toasts.
        setAiStatusNote(
          isZh
            ? '请在 Nimi Center 中连接 Nimi PC 并确认模型槽位后重试。'
            : 'Connect your Nimi PC and confirm the model slot in Nimi Center, then try again.'
        );
        return;
      }

      if (result.status === 'cancelled') {
        setAiStatusNote(isZh ? '已取消生成。' : 'Generation cancelled.');
        return;
      }

      if (result.status === 'error') {
        setAiError(result.message);
        return;
      }

      if (isFlow) {
        setFlowchartCode(result.cleanedOutput);
      } else {
        setMindmapCode(result.cleanedOutput);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setStreaming(false);
    }
  };

  const insertMindmapToBoard = () => {
    if (!mindmapElements.length) {
      return;
    }
    const rect = PlaitBoard.getBoardContainer(board).getBoundingClientRect();
    const focusPoint = [rect.width / 4, rect.height / 2 - 20];
    const zoom = board.viewport.zoom || 1;
    const origination = getViewportOrigination(board) ?? [0, 0];
    const focusX = origination[0] + focusPoint[0] / zoom;
    const focusY = origination[1] + focusPoint[1] / zoom;
    board.insertFragment(
      {
        elements: JSON.parse(JSON.stringify(mindmapElements)) as PlaitElement[],
      },
      [focusX, focusY],
      WritableClipboardOperationType.paste
    );
    showToast({
      type: 'success',
      message: isZh ? '已将 AI 思维导图插入画布' : 'Inserted AI mind map onto the board',
    });
    onOpenChange(false);
  };

  const insertFlowchartToBoard = () => {
    if (!flowchartElements.length) {
      return;
    }
    const rect = PlaitBoard.getBoardContainer(board).getBoundingClientRect();
    const focusPoint = [rect.width / 2, rect.height / 2];
    const zoom = board.viewport.zoom || 1;
    const origination = getViewportOrigination(board) ?? [0, 0];
    const centerX = origination[0] + focusPoint[0] / zoom;
    const centerY = origination[1] + focusPoint[1] / zoom;
    const nonGroups = flowchartElements.filter((ele) => !PlaitGroupElement.isGroup(ele));
    const elementRect = nonGroups.length
      ? RectangleClient.getBoundingRectangle(
          nonGroups.map((ele) => RectangleClient.getRectangleByPoints(ele.points as Point[]))
        )
      : { width: 0, height: 0 };
    const startPoint: Point = [centerX - elementRect.width / 2, centerY - elementRect.height / 2];
    board.insertFragment(
      {
        elements: JSON.parse(JSON.stringify(flowchartElements)) as PlaitElement[],
      },
      startPoint,
      WritableClipboardOperationType.paste
    );
    showToast({
      type: 'success',
      message: isZh ? '已将 AI 流程图插入画布' : 'Inserted AI flowchart onto the board',
    });
    onOpenChange(false);
  };

  const handleGenerateIllustration = async () => {
    if (artGenerating) {
      return;
    }
    if (!artPrompt.trim()) {
      setArtError(isZh ? '请输入画面描述提示词。' : 'Please enter an illustration prompt.');
      return;
    }

    const controller = new AbortController();
    artAbortRef.current = controller;
    setArtGenerating(true);
    setArtError(null);
    setAiStatusNote(null);
    setArtProgress(null);

    try {
      const result = await generateBoardIllustration({
        prompt: artPrompt,
        style: artStyle,
        aspectRatio: artAspect,
        signal: controller.signal,
        onProgress: (progress) => setArtProgress(progress),
      });

      if (result.status === 'connection-required') {
        setAiStatusNote(
          isZh
            ? '请在 Nimi Center 中连接 Nimi PC 并为 illustration 槽位选择图像模型后再试。'
            : 'Connect your Nimi PC and configure the optional "illustration" slot in Nimi Center, then try again.'
        );
        return;
      }

      if (result.status === 'cancelled') {
        setAiStatusNote(isZh ? '已取消插画生成。' : 'Illustration generation cancelled.');
        return;
      }

      if (result.status === 'error') {
        setArtError(result.message);
        return;
      }

      clearArtPreview();
      const copy = new Uint8Array(result.bytes.byteLength);
      copy.set(result.bytes);
      const blob = new Blob([copy.buffer], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      artUrlRef.current = url;
      setArtImage({
        url,
        bytes: copy,
        mimeType: result.mimeType,
        width: result.width,
        height: result.height,
      });
    } finally {
      if (artAbortRef.current === controller) {
        artAbortRef.current = null;
      }
      setArtGenerating(false);
    }
  };

  const handleInsertIllustration = async () => {
    if (!artImage) {
      return;
    }
    const ext = artImage.mimeType.includes('jpeg')
      ? 'jpg'
      : artImage.mimeType.includes('webp')
        ? 'webp'
        : 'png';
    const copy = new Uint8Array(artImage.bytes.byteLength);
    copy.set(artImage.bytes);
    const file = new File([copy.buffer], `drawnix-ai-${Date.now()}.${ext}`, {
      type: artImage.mimeType,
    });
    await insertImage(board, file);
    showToast({
      type: 'success',
      message: isZh ? '已将 AI 插画插入画布' : 'Inserted AI illustration onto the board',
    });
    onOpenChange(false);
  };

  const handleDownloadIllustration = () => {
    if (!artImage) {
      return;
    }
    const link = document.createElement('a');
    link.href = artImage.url;
    link.download = `drawnix-illustration-${Date.now()}.png`;
    link.click();
  };

  const activeSlotId = activeTab === 'illustration' ? ILLUSTRATION_SLOT_ID : MAIN_SLOT_ID;
  const hasBoardNodes = canvasContext.summaryText.length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="Dialog nimi-dialog"
        container={container}
        data-testid="nimi-ai-dialog"
      >
        <div className="nimi-dialog__header">
          <div className="nimi-dialog__title-group">
            {NimiSparklesIcon}
            <DialogHeading>
              {isZh ? 'Nimi AI 画布助手' : 'Nimi AI Canvas Assistant'}
            </DialogHeading>
          </div>
          <div className="nimi-dialog__header-actions">
            <nimi-model-pill slot-id={activeSlotId}></nimi-model-pill>
            <button
              type="button"
              className="nimi-dialog__close"
              aria-label={isZh ? '关闭' : 'Close'}
              onClick={() => onOpenChange(false)}
            >
              ×
            </button>
          </div>
        </div>

        <div className="nimi-dialog__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'mindmap'}
            className={`nimi-dialog__tab ${activeTab === 'mindmap' ? 'nimi-dialog__tab--active' : ''}`}
            data-testid="nimi-ai-tab-mindmap"
            onClick={() => setActiveTab('mindmap')}
          >
            {isZh ? 'AI 思维导图' : 'AI Mind Map'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'flowchart'}
            className={`nimi-dialog__tab ${activeTab === 'flowchart' ? 'nimi-dialog__tab--active' : ''}`}
            data-testid="nimi-ai-tab-flowchart"
            onClick={() => setActiveTab('flowchart')}
          >
            {isZh ? 'AI 流程图' : 'AI Flowchart'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'illustration'}
            className={`nimi-dialog__tab ${activeTab === 'illustration' ? 'nimi-dialog__tab--active' : ''}`}
            data-testid="nimi-ai-tab-illustration"
            onClick={() => setActiveTab('illustration')}
          >
            {isZh ? 'AI 插画（可选）' : 'AI Illustration (Optional)'}
          </button>
        </div>

        <div className="nimi-dialog__body">
          {aiStatusNote && (
            <div className="nimi-dialog__banner nimi-dialog__banner--info" role="status">
              <span>{aiStatusNote}</span>
            </div>
          )}

          {activeTab === 'mindmap' && (
            <>
              <div className="nimi-dialog__prompt-bar">
                <div className="nimi-dialog__prompt-row">
                  <textarea
                    className="nimi-dialog__textarea"
                    data-testid="nimi-mindmap-prompt"
                    value={mindmapPrompt}
                    onChange={(event) => setMindmapPrompt(event.target.value)}
                    placeholder={
                      isZh
                        ? '输入主题或粘贴会议笔记，例如：「2026 产品发布计划，包含研发、测试、市场与用户反馈」...'
                        : 'Enter a topic or paste notes, e.g. "Q3 Product Launch Plan covering engineering, QA, marketing, and feedback"...'
                    }
                  />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {streaming ? (
                      <button
                        type="button"
                        className="nimi-dialog__btn nimi-dialog__btn--danger"
                        data-testid="nimi-ai-stop-btn"
                        onClick={handleStopTextStream}
                      >
                        {isZh ? '停止生成' : 'Stop'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="nimi-dialog__btn nimi-dialog__btn--primary"
                        data-testid="nimi-mindmap-generate-btn"
                        onClick={() => void handleGenerateDiagram('mindmap')}
                      >
                        {isZh ? '生成思维导图' : 'Generate Mind Map'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="nimi-dialog__chips">
                  <button
                    type="button"
                    className="nimi-dialog__chip"
                    disabled={streaming || !hasBoardNodes}
                    onClick={() => void handleGenerateDiagram('expand')}
                  >
                    {isZh
                      ? canvasContext.selectedCount > 0
                        ? `扩写已选节点 (${canvasContext.selectedCount})`
                        : '扩写当前画布内容'
                      : canvasContext.selectedCount > 0
                        ? `Expand Selected (${canvasContext.selectedCount})`
                        : 'Expand Current Board'}
                  </button>
                  <button
                    type="button"
                    className="nimi-dialog__chip"
                    disabled={streaming || !hasBoardNodes}
                    onClick={() => void handleGenerateDiagram('summarize')}
                  >
                    {isZh
                      ? canvasContext.selectedCount > 0
                        ? `总结已选节点 (${canvasContext.selectedCount})`
                        : '总结当前画布内容'
                      : canvasContext.selectedCount > 0
                        ? `Summarize Selected (${canvasContext.selectedCount})`
                        : 'Summarize Current Board'}
                  </button>
                  <button
                    type="button"
                    className="nimi-dialog__chip"
                    disabled={streaming}
                    onClick={() =>
                      setMindmapPrompt(
                        isZh
                          ? '设计一个本地优先 AI 笔记应用的核心架构与功能规划'
                          : 'Core architecture and feature roadmap for a local-first AI knowledge app'
                      )
                    }
                  >
                    {isZh ? '示例：产品架构' : 'Sample: Architecture'}
                  </button>
                </div>
              </div>

              {aiError && (
                <div className="nimi-dialog__banner nimi-dialog__banner--error" role="alert">
                  <span>{aiError}</span>
                </div>
              )}

              <div className="nimi-dialog__split">
                <div className="nimi-dialog__pane">
                  <div className="nimi-dialog__pane-header">
                    <span>
                      {isZh ? 'Markdown 思维导图源码（可编辑）' : 'Markdown Mind Map (Editable)'}
                    </span>
                    {streaming && (
                      <span className="nimi-dialog__hint">
                        {isZh ? '流式生成中…' : 'Streaming…'}
                      </span>
                    )}
                  </div>
                  <textarea
                    className="nimi-dialog__code"
                    data-testid="nimi-mindmap-output"
                    value={mindmapCode}
                    onChange={(event) => setMindmapCode(event.target.value)}
                    placeholder={
                      isZh
                        ? '# 中心主题\n- 分支一\n  - 子节点 A\n- 分支二'
                        : '# Central Topic\n- Branch 1\n  - Detail A\n- Branch 2'
                    }
                  />
                </div>

                <div className="nimi-dialog__pane">
                  <div className="nimi-dialog__pane-header">
                    <span>{isZh ? '画布实时预览' : 'Live Board Preview'}</span>
                    <button
                      type="button"
                      className="nimi-dialog__btn nimi-dialog__btn--primary"
                      data-testid="nimi-mindmap-insert-btn"
                      disabled={streaming || mindmapElements.length === 0 || Boolean(mindmapParseError)}
                      onClick={insertMindmapToBoard}
                    >
                      {isZh ? '插入画布' : 'Insert to Board'}
                    </button>
                  </div>
                  <div className="nimi-dialog__preview-box">
                    <TTDDialogOutput
                      value={mindmapElements}
                      loaded={markdownLibLoaded}
                      error={mindmapParseError}
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {activeTab === 'flowchart' && (
            <>
              <div className="nimi-dialog__prompt-bar">
                <div className="nimi-dialog__prompt-row">
                  <textarea
                    className="nimi-dialog__textarea"
                    data-testid="nimi-flowchart-prompt"
                    value={flowchartPrompt}
                    onChange={(event) => setFlowchartPrompt(event.target.value)}
                    placeholder={
                      isZh
                        ? '描述业务流程、状态流转或系统交互，例如：「用户提交工单 -> 自动分类 -> 紧急告警或常规排期 -> 处理并回访」...'
                        : 'Describe a workflow or architecture, e.g. "User submits ticket -> auto triage -> urgent escalation or standard queue -> resolve and follow up"...'
                    }
                  />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {streaming ? (
                      <button
                        type="button"
                        className="nimi-dialog__btn nimi-dialog__btn--danger"
                        data-testid="nimi-ai-stop-btn"
                        onClick={handleStopTextStream}
                      >
                        {isZh ? '停止生成' : 'Stop'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="nimi-dialog__btn nimi-dialog__btn--primary"
                        data-testid="nimi-flowchart-generate-btn"
                        onClick={() => void handleGenerateDiagram('flowchart')}
                      >
                        {isZh ? '生成流程图' : 'Generate Flowchart'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="nimi-dialog__chips">
                  <button
                    type="button"
                    className="nimi-dialog__chip"
                    disabled={streaming}
                    onClick={() =>
                      setFlowchartPrompt(
                        isZh
                          ? '软件版本发布审批流程：代码合并 -> CI 自动测试 -> 测试通过则灰度发布 -> 监控正常则全量上线，否则自动回滚'
                          : 'Release approval pipeline: merge PR -> run automated CI -> canary rollout -> monitor metrics -> full release or automatic rollback'
                      )
                    }
                  >
                    {isZh ? '示例：CI/CD 发布流程' : 'Sample: Release Pipeline'}
                  </button>
                </div>
              </div>

              {aiError && (
                <div className="nimi-dialog__banner nimi-dialog__banner--error" role="alert">
                  <span>{aiError}</span>
                </div>
              )}

              <div className="nimi-dialog__split">
                <div className="nimi-dialog__pane">
                  <div className="nimi-dialog__pane-header">
                    <span>
                      {isZh ? 'Mermaid 流程图代码（可编辑）' : 'Mermaid Syntax (Editable)'}
                    </span>
                    {streaming && (
                      <span className="nimi-dialog__hint">
                        {isZh ? '流式生成中…' : 'Streaming…'}
                      </span>
                    )}
                  </div>
                  <textarea
                    className="nimi-dialog__code"
                    data-testid="nimi-flowchart-output"
                    value={flowchartCode}
                    onChange={(event) => setFlowchartCode(event.target.value)}
                    placeholder={'flowchart TD\n  A[Start] --> B{Approved?}\n  B -->|Yes| C[Ship]\n  B -->|No| D[Revise]'}
                  />
                </div>

                <div className="nimi-dialog__pane">
                  <div className="nimi-dialog__pane-header">
                    <span>{isZh ? '画布实时预览' : 'Live Board Preview'}</span>
                    <button
                      type="button"
                      className="nimi-dialog__btn nimi-dialog__btn--primary"
                      data-testid="nimi-flowchart-insert-btn"
                      disabled={
                        streaming || flowchartElements.length === 0 || Boolean(flowchartParseError)
                      }
                      onClick={insertFlowchartToBoard}
                    >
                      {isZh ? '插入画布' : 'Insert to Board'}
                    </button>
                  </div>
                  <div className="nimi-dialog__preview-box">
                    <TTDDialogOutput
                      value={flowchartElements}
                      loaded={mermaidLibLoaded}
                      error={flowchartParseError}
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {activeTab === 'illustration' && (
            <>
              <div className="nimi-dialog__prompt-bar">
                <div className="nimi-dialog__prompt-row">
                  <textarea
                    className="nimi-dialog__textarea"
                    data-testid="nimi-illustration-prompt"
                    value={artPrompt}
                    onChange={(event) => setArtPrompt(event.target.value)}
                    placeholder={
                      isZh
                        ? '输入希望插入白板的配图或概念插画描述，例如：「极简等距视角云架构插画，浅色白板背景，清晰线条」...'
                        : 'Describe artwork to place onto the board, e.g. "Clean isometric illustration of a distributed architecture diagram on light paper background"...'
                    }
                  />
                </div>

                <div className="nimi-dialog__prompt-row">
                  <select
                    className="nimi-dialog__select"
                    aria-label={isZh ? '宽高比' : 'Aspect Ratio'}
                    value={artAspect}
                    onChange={(event) =>
                      setArtAspect(event.target.value as IllustrationAspectRatio)
                    }
                  >
                    <option value="16:9">16:9</option>
                    <option value="1:1">1:1</option>
                    <option value="4:3">4:3</option>
                  </select>
                  <input
                    type="text"
                    className="nimi-dialog__input"
                    value={artStyle}
                    onChange={(event) => setArtStyle(event.target.value)}
                    placeholder={
                      isZh
                        ? '可选风格，例如：手绘白板、扁平矢量、建筑草图'
                        : 'Optional style (e.g. whiteboard sketch, flat vector, editorial)'
                    }
                  />
                  {artGenerating ? (
                    <button
                      type="button"
                      className="nimi-dialog__btn nimi-dialog__btn--danger"
                      onClick={() => artAbortRef.current?.abort()}
                    >
                      {isZh ? '取消生成' : 'Cancel'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="nimi-dialog__btn nimi-dialog__btn--primary"
                      data-testid="nimi-illustration-generate-btn"
                      onClick={() => void handleGenerateIllustration()}
                    >
                      {isZh ? '生成插画' : 'Generate Illustration'}
                    </button>
                  )}
                </div>
              </div>

              {artError && (
                <div className="nimi-dialog__banner nimi-dialog__banner--error" role="alert">
                  <span>{artError}</span>
                </div>
              )}

              <div className="nimi-dialog__art-preview">
                {artImage ? (
                  <img
                    src={artImage.url}
                    alt={artPrompt || (isZh ? 'AI 生成插画预览' : 'Generated AI illustration')}
                  />
                ) : artGenerating ? (
                  <div className="nimi-dialog__placeholder">
                    {isZh
                      ? `正在生成画布插画…${artProgress ? ` (${artProgress.status}${artProgress.progressPercent ? ` ${Math.round(artProgress.progressPercent)}%` : ''})` : ''}`
                      : `Generating board illustration…${artProgress ? ` (${artProgress.status}${artProgress.progressPercent ? ` ${Math.round(artProgress.progressPercent)}%` : ''})` : ''}`}
                  </div>
                ) : (
                  <div className="nimi-dialog__placeholder">
                    {isZh
                      ? 'illustration 为可选图像生成槽位。配置后可直接生成插画并一键插入 Drawnix 白板。'
                      : 'The "illustration" image slot is optional. Configure an image model in Nimi Center to generate artwork and place it directly onto the Drawnix board.'}
                  </div>
                )}
              </div>

              <div className="nimi-dialog__footer">
                <span className="nimi-dialog__hint">
                  {artImage && artImage.width > 0
                    ? `${artImage.width} × ${artImage.height} · ${artImage.mimeType}`
                    : isZh
                      ? '由 Nimi Runtime `image.generate` 驱动'
                      : 'Powered by Nimi Runtime `image.generate`'}
                </span>
                <div className="nimi-dialog__board-actions">
                  <button
                    type="button"
                    className="nimi-dialog__btn"
                    disabled={!artImage}
                    onClick={handleDownloadIllustration}
                  >
                    {isZh ? '下载 PNG' : 'Download PNG'}
                  </button>
                  <button
                    type="button"
                    className="nimi-dialog__btn nimi-dialog__btn--primary"
                    data-testid="nimi-illustration-insert-btn"
                    disabled={!artImage}
                    onClick={() => void handleInsertIllustration()}
                  >
                    {isZh ? '插入画布' : 'Insert onto Board'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
