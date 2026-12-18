import { useEffect, useState } from 'react';
import { useBoard, useListRender } from '@plait-board/react-board';
import { BoardTransforms, PlaitBoard, type PlaitElement, type PlaitTheme, type Viewport } from '@plait/core';
import {
  Dialog,
  DialogContent,
  DialogHeading,
  useDrawnix,
  useI18n,
} from '@drawnix/drawnix';
import {
  buildBoardSnapshot,
  connectAndListSavedBoards,
  deleteBoardFromNimiPc,
  dismissGuestBoardPrompt,
  getActiveSavedBoardId,
  getCachedSavedBoards,
  isGuestBoardPromptDismissed,
  listSavedBoardsPassive,
  loadBoardFromNimiPc,
  saveBoardToNimiPc,
  subscribeBoardStorageCache,
  type DrawnixBoardSnapshot,
  type SavedBoardEntry,
} from './board-storage';
import { getNimiSessionState, subscribeNimiSession } from './runtime';
import { NimiBoardsIcon } from './NimiIcons';
import './nimi-dialogs.scss';

export interface NimiSavedBoardsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: HTMLElement | null;
  onBoardLoaded: (snapshot: {
    children: PlaitElement[];
    viewport?: Viewport;
    theme?: PlaitTheme;
  }) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatTimestamp(iso: string, isZh: boolean): string {
  try {
    return new Date(iso).toLocaleString(isZh ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function NimiSavedBoardsDialog({
  open,
  onOpenChange,
  container,
  onBoardLoaded,
}: NimiSavedBoardsDialogProps) {
  const board = useBoard();
  const listRender = useListRender();
  const { showToast } = useDrawnix();
  const { language } = useI18n();
  const isZh = language === 'zh';

  const [session, setSession] = useState(() => getNimiSessionState());
  const [entries, setEntries] = useState<readonly SavedBoardEntry[]>(() => getCachedSavedBoards());
  const [activeId, setActiveId] = useState<string | null>(() => getActiveSavedBoardId());
  const [boardName, setBoardName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [, setDismissVersion] = useState(0);

  useEffect(() => {
    const unsubSession = subscribeNimiSession((next) => setSession(next));
    const unsubCache = subscribeBoardStorageCache(() => {
      setEntries([...getCachedSavedBoards()]);
      setActiveId(getActiveSavedBoardId());
    });
    return () => {
      unsubSession();
      unsubCache();
    };
  }, []);

  // Passive refresh when dialog opens while already connected (never forces login on open).
  useEffect(() => {
    if (!open) {
      return;
    }
    setError(null);
    setNotice(null);
    const activeEntry = getCachedSavedBoards().find((item) => item.id === getActiveSavedBoardId());
    if (activeEntry && !boardName) {
      setBoardName(activeEntry.name);
    }
    if (getNimiSessionState().connected) {
      setBusy(true);
      void listSavedBoardsPassive()
        .then((res) => {
          setEntries(res.entries);
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => setBusy(false));
    }
  }, [open, session.connected]);

  const applySnapshotToCanvas = (snapshot: DrawnixBoardSnapshot) => {
    board.children = snapshot.elements;
    board.viewport = snapshot.viewport || { zoom: 1 };
    if (snapshot.theme) {
      board.theme = snapshot.theme;
    }
    listRender.update(board.children, {
      board,
      parent: board,
      parentG: PlaitBoard.getElementHost(board),
    });
    BoardTransforms.fitViewport(board);
    onBoardLoaded({
      children: snapshot.elements,
      viewport: snapshot.viewport,
      theme: snapshot.theme,
    });
  };

  const handleConnectAndRefresh = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await connectAndListSavedBoards();
      if (result.status === 'connection-required') {
        setNotice(
          isZh
            ? '请在 Nimi Center 中连接你的 Nimi PC 后刷新已存画布。'
            : 'Connect your Nimi PC in Nimi Center to access Nimi PC Saved Boards.'
        );
        return;
      }
      setEntries(result.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBoard = async (overwriteId?: string, overrideName?: string) => {
    const resolvedName =
      (overrideName ?? boardName).trim() ||
      (isZh
        ? `白板 ${new Date().toLocaleDateString('zh-CN')}`
        : `Board ${new Date().toLocaleDateString('en-US')}`);

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const snapshot = buildBoardSnapshot({
        elements: board.children,
        viewport: board.viewport,
        theme: board.theme,
      });
      const result = await saveBoardToNimiPc({
        id: overwriteId,
        name: resolvedName,
        snapshot,
      });
      if (result.status === 'connection-required') {
        setNotice(
          isZh
            ? '未连接到 Nimi PC，当前画布仅保留在浏览器本地，尚未保存到 Nimi PC。'
            : 'Not connected to Nimi PC. Your canvas remains local-only and was not saved to Nimi PC.'
        );
        return;
      }
      setEntries(result.entries);
      setActiveId(result.entry.id);
      setBoardName(result.entry.name);
      const tierLabel =
        result.entry.storageKind === 'assets'
          ? isZh
            ? '资产大文件存储'
            : 'Asset Storage (>200 KiB)'
          : 'JSON';
      setNotice(
        isZh
          ? `已保存「${result.entry.name}」到 Nimi PC（${formatBytes(result.entry.sizeBytes)} · ${tierLabel}）。`
          : `Saved "${result.entry.name}" to Nimi PC (${formatBytes(result.entry.sizeBytes)} · ${tierLabel}).`
      );
      showToast({
        type: 'success',
        message: isZh ? `已保存到 Nimi PC：${result.entry.name}` : `Saved to Nimi PC: ${result.entry.name}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLoadBoard = async (entry: SavedBoardEntry) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await loadBoardFromNimiPc(entry.id);
      if (result.status === 'connection-required') {
        setNotice(
          isZh
            ? '请先在 Nimi Center 中连接你的 Nimi PC。'
            : 'Please connect your Nimi PC in Nimi Center first.'
        );
        return;
      }
      if (result.status === 'not-found') {
        setError(
          isZh ? '未找到该画布，可能已被删除。' : 'That saved board could not be found.'
        );
        return;
      }
      applySnapshotToCanvas(result.snapshot);
      setActiveId(result.entry.id);
      setBoardName(result.entry.name);
      showToast({
        type: 'success',
        message: isZh ? `已加载画布：${result.entry.name}` : `Loaded board: ${result.entry.name}`,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBoard = async (entry: SavedBoardEntry) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await deleteBoardFromNimiPc(entry.id);
      if (result.status === 'connection-required') {
        return;
      }
      setEntries(result.entries);
      setNotice(
        isZh ? `已从 Nimi PC 删除「${entry.name}」。` : `Removed "${entry.name}" from Nimi PC.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const hasNonEmptyGuestDraft =
    session.connected &&
    activeId === null &&
    (board.children?.length ?? 0) > 0 &&
    !isGuestBoardPromptDismissed(session.viewKey);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="Dialog nimi-dialog nimi-dialog--compact"
        container={container}
        data-testid="nimi-saved-boards-dialog"
      >
        <div className="nimi-dialog__header">
          <div className="nimi-dialog__title-group">
            {NimiBoardsIcon}
            <DialogHeading>
              {isZh ? 'Nimi PC 已存画布' : 'Nimi PC Saved Boards'}
            </DialogHeading>
          </div>
          <div className="nimi-dialog__header-actions">
            <button
              type="button"
              className="nimi-dialog__btn"
              disabled={busy}
              onClick={() => void handleConnectAndRefresh()}
            >
              {session.connected
                ? isZh
                  ? '刷新列表'
                  : 'Refresh'
                : isZh
                  ? '连接 Nimi PC'
                  : 'Connect Nimi PC'}
            </button>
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

        <div className="nimi-dialog__body">
          {session.connected ? (
            <div className="nimi-dialog__banner nimi-dialog__banner--success">
              <span>
                {isZh
                  ? `已连接 Nimi PC（${session.accountLabel ?? '当前账号'}）。画布归档保存在你的 Nimi PC 受管存储中。`
                  : `Connected to Nimi PC (${session.accountLabel ?? 'Active account'}). Saved boards are stored in Nimi Runtime managed storage.`}
              </span>
            </div>
          ) : (
            <div className="nimi-dialog__banner nimi-dialog__banner--warn">
              <span>
                {isZh
                  ? '访客预览（仅浏览器本地存储）：当前画布尚未保存到 Nimi PC。连接后可显式归档保存。'
                  : 'Guest Preview (local browser only): your canvas is not yet saved to Nimi PC. Connect to save named boards explicitly.'}
              </span>
            </div>
          )}

          {hasNonEmptyGuestDraft && (
            <div
              className="nimi-dialog__banner nimi-dialog__banner--info"
              data-testid="nimi-guest-isolation-banner"
            >
              <span>
                {isZh
                  ? `检测到当前画布有 ${board.children.length} 个本地草稿元素（不会自动合并）。是否将其显式另存到 Nimi PC？`
                  : `You have ${board.children.length} local guest board element(s). Guest drafts are never merged silently—import into Nimi PC Saved Boards?`}
              </span>
              <div className="nimi-dialog__board-actions">
                <button
                  type="button"
                  className="nimi-dialog__btn nimi-dialog__btn--primary"
                  disabled={busy}
                  onClick={() =>
                    void handleSaveBoard(
                      undefined,
                      boardName.trim() || (isZh ? '导入的访客草稿' : 'Imported Guest Draft')
                    )
                  }
                >
                  {isZh ? '保存到 Nimi PC' : 'Save Guest Draft'}
                </button>
                <button
                  type="button"
                  className="nimi-dialog__btn"
                  onClick={() => {
                    dismissGuestBoardPrompt(session.viewKey);
                    setDismissVersion((v) => v + 1);
                  }}
                >
                  {isZh ? '暂不导入' : 'Keep Local Only'}
                </button>
              </div>
            </div>
          )}

          {notice && (
            <div className="nimi-dialog__banner nimi-dialog__banner--info" role="status">
              <span>{notice}</span>
            </div>
          )}

          {error && (
            <div className="nimi-dialog__banner nimi-dialog__banner--error" role="alert">
              <span>{error}</span>
            </div>
          )}

          <div className="nimi-dialog__card">
            <div className="nimi-dialog__pane-header">
              <span>{isZh ? '保存当前画布到 Nimi PC' : 'Save Current Board to Nimi PC'}</span>
              <span className="nimi-dialog__hint">
                {isZh
                  ? `当前元素：${board.children?.length ?? 0}`
                  : `Current elements: ${board.children?.length ?? 0}`}
              </span>
            </div>
            <div className="nimi-dialog__prompt-row">
              <input
                type="text"
                className="nimi-dialog__input"
                data-testid="nimi-board-name-input"
                value={boardName}
                onChange={(event) => setBoardName(event.target.value)}
                placeholder={
                  isZh ? '输入画布名称（例如：产品路线图）' : 'Enter board name (e.g. Q3 Roadmap)'
                }
              />
              {activeId && session.connected && (
                <button
                  type="button"
                  className="nimi-dialog__btn"
                  disabled={busy}
                  onClick={() => void handleSaveBoard(activeId)}
                >
                  {isZh ? '更新当前存档' : 'Update Current'}
                </button>
              )}
              <button
                type="button"
                className="nimi-dialog__btn nimi-dialog__btn--primary"
                data-testid="nimi-board-save-btn"
                disabled={busy}
                onClick={() => void handleSaveBoard()}
              >
                {isZh ? '保存为新画布' : 'Save to Nimi PC'}
              </button>
            </div>
          </div>

          <div className="nimi-dialog__pane-header">
            <span>
              {isZh ? `已存画布 (${entries.length})` : `Saved Boards (${entries.length})`}
            </span>
            <span className="nimi-dialog__hint">
              {isZh
                ? '超过 200 KiB 自动存入资产存储并校验 SHA-256'
                : 'Boards >200 KiB spill automatically to verified asset storage'}
            </span>
          </div>

          <div className="nimi-dialog__board-list" data-testid="nimi-saved-boards-list">
            {!session.connected ? (
              <div className="nimi-dialog__placeholder" style={{ margin: '16px auto' }}>
                {isZh
                  ? '点击右上角「连接 Nimi PC」查看或管理当前账号的已存画布。'
                  : 'Click "Connect Nimi PC" above to browse and restore saved boards for your account.'}
              </div>
            ) : entries.length === 0 ? (
              <div className="nimi-dialog__placeholder" style={{ margin: '16px auto' }}>
                {isZh
                  ? '你的 Nimi PC 中还没有已存画布，点击上方按钮即可保存当前画布。'
                  : 'No saved boards on your Nimi PC yet. Save your current canvas above.'}
              </div>
            ) : (
              entries.map((entry) => (
                <div key={entry.id} className="nimi-dialog__board-item">
                  <div className="nimi-dialog__board-meta">
                    <span className="nimi-dialog__board-name">
                      {entry.name}
                      {activeId === entry.id ? (isZh ? ' · 当前' : ' · Active') : ''}
                    </span>
                    <span className="nimi-dialog__board-sub">
                      {entry.elementCount} {isZh ? '个元素' : 'elements'} ·{' '}
                      {formatBytes(entry.sizeBytes)} ·{' '}
                      {entry.storageKind === 'assets' ? 'Asset' : 'JSON'} ·{' '}
                      {formatTimestamp(entry.savedAt, isZh)}
                    </span>
                  </div>
                  <div className="nimi-dialog__board-actions">
                    <button
                      type="button"
                      className="nimi-dialog__btn nimi-dialog__btn--primary"
                      disabled={busy}
                      onClick={() => void handleLoadBoard(entry)}
                    >
                      {isZh ? '加载' : 'Load'}
                    </button>
                    <button
                      type="button"
                      className="nimi-dialog__btn nimi-dialog__btn--danger"
                      disabled={busy}
                      onClick={() => void handleDeleteBoard(entry)}
                    >
                      {isZh ? '删除' : 'Delete'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
