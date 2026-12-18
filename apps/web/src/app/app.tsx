import { useState, useEffect, useRef, type MutableRefObject } from 'react';
import {
  Drawnix,
  DrawnixToolState,
  MenuItem,
  ToolButton,
  useI18n,
  type DrawnixBoard,
} from '@drawnix/drawnix';
import { BoardTransforms, PlaitBoard, PlaitElement, PlaitTheme, Viewport } from '@plait/core';
import { useBoard, useListRender } from '@plait-board/react-board';
import localforage from 'localforage';
import { initNimiLifecycle, onNimiSessionCleared } from '../nimi/runtime';
import { getActiveSavedBoardId, setActiveSavedBoardId } from '../nimi/board-storage';
import { NimiAiDialog } from '../nimi/NimiAiDialog';
import { NimiSavedBoardsDialog } from '../nimi/NimiSavedBoardsDialog';
import { NimiBoardsIcon, NimiSparklesIcon } from '../nimi/NimiIcons';

type AppValue = {
  children: PlaitElement[];
  viewport?: Viewport;
  theme?: PlaitTheme;
};

type Language = 'zh' | 'en' | 'ru' | 'ar' | 'vi';

type MainBoardPreference = {
  language: Language;
  copyTransparent: boolean;
  exportTransparent: boolean;
};

const MAIN_BOARD_CONTENT_KEY = 'main_board_content';
const MAIN_BOARD_TOOL_STATE_KEY = 'main_board_tool_state';
const MAIN_BOARD_PREFERENCE_KEY = 'main_board_preference';

localforage.config({
  name: 'Drawnix',
  storeName: 'drawnix_store',
  driver: [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
});

function NimiAppMenuItems({
  onOpenAi,
  onOpenBoards,
}: {
  onOpenAi: () => void;
  onOpenBoards: () => void;
}) {
  const { language } = useI18n();
  const isZh = language === 'zh';
  return (
    <>
      <MenuItem
        data-testid="nimi-ai-menu-item"
        icon={NimiSparklesIcon}
        onSelect={onOpenAi}
        aria-label={isZh ? 'Nimi AI 画布助手' : 'Nimi AI Canvas Assistant'}
      >
        {isZh ? 'Nimi AI 画布助手' : 'Nimi AI Canvas Assistant'}
      </MenuItem>
      <MenuItem
        data-testid="nimi-boards-menu-item"
        icon={NimiBoardsIcon}
        onSelect={onOpenBoards}
        aria-label={isZh ? 'Nimi PC 已存画布' : 'Nimi PC Saved Boards'}
      >
        {isZh ? 'Nimi PC 已存画布' : 'Nimi PC Saved Boards'}
      </MenuItem>
    </>
  );
}

function NimiExtraToolsItem({ onOpenAi }: { onOpenAi: () => void }) {
  const { language } = useI18n();
  const isZh = language === 'zh';
  return (
    <MenuItem
      data-testid="nimi-ai-extra-tools-item"
      icon={NimiSparklesIcon}
      onSelect={onOpenAi}
      aria-label={isZh ? 'Nimi AI 生成图表' : 'Nimi AI Generator'}
    >
      {isZh ? 'Nimi AI 生成图表' : 'Nimi AI Generator'}
    </MenuItem>
  );
}

function NimiToolbarActionButton({
  selected,
  onOpenAi,
}: {
  selected: boolean;
  onOpenAi: () => void;
}) {
  const { language } = useI18n();
  const isZh = language === 'zh';
  const label = isZh ? 'Nimi AI 助手' : 'Nimi AI Assistant';
  return (
    <ToolButton
      type="icon"
      className="nimi-ai-toolbar-button"
      data-testid="nimi-ai-toolbar-button"
      visible={true}
      selected={selected}
      icon={NimiSparklesIcon}
      title={label}
      aria-label={label}
      onPointerUp={onOpenAi}
    />
  );
}

function NimiSessionCanvasRestorer({
  viewingNimiBoardRef,
  onRestoreGuestBoard,
}: {
  viewingNimiBoardRef: MutableRefObject<boolean>;
  onRestoreGuestBoard: () => Promise<AppValue>;
}) {
  const board = useBoard();
  const listRender = useListRender();

  useEffect(() => {
    return onNimiSessionCleared(() => {
      if (!viewingNimiBoardRef.current) {
        return;
      }
      viewingNimiBoardRef.current = false;
      // Clear authenticated Nimi PC board from live canvas and restore local guest draft.
      void onRestoreGuestBoard().then((guestValue) => {
        board.children = guestValue.children;
        board.viewport = guestValue.viewport || { zoom: 1 };
        if (guestValue.theme) {
          board.theme = guestValue.theme;
        }
        listRender.update(board.children, {
          board,
          parent: board,
          parentG: PlaitBoard.getElementHost(board),
        });
        if (guestValue.children.length > 0) {
          BoardTransforms.fitViewport(board);
        }
      });
    });
  }, [board, listRender, onRestoreGuestBoard, viewingNimiBoardRef]);

  return null;
}

export function App() {
  const [value, setValue] = useState<AppValue>({ children: [] });
  const [initialToolState, setInitialToolState] = useState<Partial<DrawnixToolState>>();
  const [preference, setPreference] = useState<MainBoardPreference>({
    language: 'zh',
    copyTransparent: false,
    exportTransparent: false,
  });
  const [loaded, setLoaded] = useState(false);
  const [tutorial, setTutorial] = useState(false);

  const [aiDialogOpen, setAiDialogOpen] = useState(false);
  const [boardsDialogOpen, setBoardsDialogOpen] = useState(false);
  const boardRef = useRef<DrawnixBoard | null>(null);
  const viewingNimiBoardRef = useRef(false);

  // Passive Nimi lifecycle attach (never prompts or opens Nimi Center on cold load).
  useEffect(() => {
    initNimiLifecycle();
  }, []);

  const updatePreference = (partialPreference: Partial<MainBoardPreference>) => {
    setPreference((currentPreference) => {
      const nextPreference = { ...currentPreference, ...partialPreference };
      void localforage.setItem(MAIN_BOARD_PREFERENCE_KEY, nextPreference);
      return nextPreference;
    });
  };

  useEffect(() => {
    const loadData = async () => {
      const [storedData, storedToolState, storedPreference] = await Promise.all([
        localforage.getItem(MAIN_BOARD_CONTENT_KEY),
        localforage.getItem(MAIN_BOARD_TOOL_STATE_KEY),
        localforage.getItem(MAIN_BOARD_PREFERENCE_KEY),
      ]);
      if (storedData) {
        const appValue = storedData as AppValue;
        setValue(appValue);
        if (appValue.children && appValue.children.length === 0) {
          setTutorial(true);
        }
      } else {
        setTutorial(true);
      }
      if (storedToolState) {
        setInitialToolState(storedToolState as Partial<DrawnixToolState>);
      }
      if (storedPreference) {
        setPreference(storedPreference as MainBoardPreference);
      }
      setLoaded(true);
    };
    void loadData();
  }, []);

  const restoreGuestBoard = async (): Promise<AppValue> => {
    const storedData = await localforage.getItem(MAIN_BOARD_CONTENT_KEY);
    const guestValue: AppValue = storedData
      ? (storedData as AppValue)
      : { children: [], viewport: { zoom: 1 } };
    setValue(guestValue);
    setTutorial(!guestValue.children || guestValue.children.length === 0);
    return guestValue;
  };

  if (!loaded) {
    return null;
  }

  return (
    <Drawnix
      value={value.children}
      viewport={value.viewport}
      theme={value.theme}
      initialToolState={initialToolState}
      initialLanguage={preference.language}
      initialPreference={{
        copyTransparent: preference.copyTransparent,
        exportTransparent: preference.exportTransparent,
      }}
      onLanguageChange={(language) => {
        updatePreference({ language });
      }}
      onPreferenceChange={({ copyTransparent, exportTransparent }) => {
        updatePreference({ copyTransparent, exportTransparent });
      }}
      onChange={(next) => {
        const newValue = next as AppValue;
        // Strict guest-draft isolation: only persist to localforage when working on guest canvas.
        if (getActiveSavedBoardId() === null) {
          void localforage.setItem(MAIN_BOARD_CONTENT_KEY, newValue);
        }
        setValue(newValue);
        if (newValue.children && newValue.children.length > 0) {
          setTutorial(false);
        }
      }}
      onToolStateChange={(toolState) => {
        void localforage.setItem(MAIN_BOARD_TOOL_STATE_KEY, toolState);
      }}
      tutorial={tutorial}
      afterInit={(board) => {
        boardRef.current = board as DrawnixBoard;
        setActiveSavedBoardId(null);
      }}
      appMenuExtra={
        <NimiAppMenuItems
          onOpenAi={() => setAiDialogOpen(true)}
          onOpenBoards={() => setBoardsDialogOpen(true)}
        />
      }
      extraToolsMenuExtra={<NimiExtraToolsItem onOpenAi={() => setAiDialogOpen(true)} />}
      creationToolbarExtra={
        <NimiToolbarActionButton
          selected={aiDialogOpen}
          onOpenAi={() => setAiDialogOpen(true)}
        />
      }
      renderOverlay={({ container }) => (
        <>
          <NimiSessionCanvasRestorer
            viewingNimiBoardRef={viewingNimiBoardRef}
            onRestoreGuestBoard={restoreGuestBoard}
          />
          <NimiAiDialog
            open={aiDialogOpen}
            onOpenChange={setAiDialogOpen}
            container={container}
          />
          <NimiSavedBoardsDialog
            open={boardsDialogOpen}
            onOpenChange={setBoardsDialogOpen}
            container={container}
            onBoardLoaded={(loadedValue) => {
              viewingNimiBoardRef.current = true;
              setValue(loadedValue);
              if (loadedValue.children.length > 0) {
                setTutorial(false);
              }
            }}
          />
        </>
      )}
    ></Drawnix>
  );
}

export default App;
