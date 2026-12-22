import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from '@nimiplatform/app-shell';

export {
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
};

export const MAIN_SLOT_ID = 'main';
export const ILLUSTRATION_SLOT_ID = 'illustration';

export type RequireRuntimeFn = (
  options?: NimiRequireRuntimeOptions
) => Promise<NimiRequireRuntimeResult>;

export interface NimiSlotModelSummary {
  readonly modelName: string;
  readonly source: string;
  readonly posture: string;
  readonly ready: boolean;
}

export interface NimiSessionState {
  readonly nimiMode: boolean;
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly accountLabel: string | null;
  readonly slotModels: Readonly<Record<string, NimiSlotModelSummary>>;
}

type SessionListener = (state: NimiSessionState) => void;
type ClearListener = (reason: string) => void;
type LastDisconnectReason = NimiScopeChangeReason | 'disconnected' | null;

const REVOCATION_REASON_CODES = new Set<string>([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

const sessionListeners = new Set<SessionListener>();
const clearListeners = new Set<ClearListener>();
const activeOperations = new Set<(reason: string) => void>();

let customRequireRuntime: RequireRuntimeFn | null = null;
let initialized = false;
let attachedShell: NimiShellElement | null = null;
let activeScope: NimiAppScope | null = null;
let activeViewKey: string | null = null;
let activeIdentityViewKey: string | null = null;
let revocationCleared = false;
let lastDisconnectReason: LastDisconnectReason = null;

let sessionState: NimiSessionState = {
  nimiMode: false,
  connected: false,
  viewKey: null,
  accountLabel: null,
  slotModels: {},
};

export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== 'undefined' &&
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__
  ) {
    return true;
  }
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    if (document.querySelector('nimi-shell') !== null) {
      return true;
    }
  }
  const env = (import.meta as { env?: Record<string, unknown> }).env;
  return env?.VITE_NIMI_MODE === '1';
}

export class NimiConnectionRequiredError extends Error {
  readonly code = NIMI_CONNECTION_REQUIRED_REASON_CODE;
  readonly reason: NimiRequireRuntimeReason;
  readonly prompted: boolean;
  readonly slotId?: string;
  readonly feature?: string;

  constructor(result: NimiRequireRuntimeBlockedResult, feature?: string) {
    super(formatConnectionRequiredReason(result.reason, feature, result.slotId));
    this.name = 'NimiConnectionRequiredError';
    this.reason = result.reason;
    this.prompted = result.prompted;
    if (result.slotId !== undefined) {
      this.slotId = result.slotId;
    }
    if (feature !== undefined) {
      this.feature = feature;
    }
  }
}

export function isNimiConnectionRequiredError(
  error: unknown
): error is NimiConnectionRequiredError {
  if (error instanceof NimiConnectionRequiredError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  return (error as { code?: unknown }).code === NIMI_CONNECTION_REQUIRED_REASON_CODE;
}

export function formatConnectionRequiredReason(
  reason: NimiRequireRuntimeReason,
  feature?: string,
  slotId?: string,
  zh = false
): string {
  if (reason === 'slot-unconfigured' || reason === 'slot-blocked') {
    const slot = slotId ?? MAIN_SLOT_ID;
    return zh
      ? `请先在 Nimi Center 中为「${slot}」槽位配置可用模型，再使用${feature ?? '此 AI 功能'}。`
      : `Configure an available model for the "${slot}" slot in Nimi Center before using ${feature ?? 'this AI action'}.`;
  }
  if (reason === 'revoked') {
    return zh
      ? '你的 Nimi PC 授权已撤销或暂停，请在 Nimi Center 重新连接后继续。'
      : 'Your Nimi PC authorization was revoked or paused. Reconnect in Nimi Center to continue.';
  }
  return zh
    ? `请在 Nimi Center 中登录并连接你的 Nimi PC 以使用${feature ?? '此功能'}。`
    : `Sign in and connect your Nimi PC in Nimi Center to use ${feature ?? 'this feature'}.`;
}

/** Test seam to inject a mock `requireNimiRuntime` without touching DOM globals. */
export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn;
}

function getActiveShell(): NimiShellElement | null {
  return attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
}

function readIdentityViewKey(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot || snapshot.identity?.status !== 'signed-in') {
    return null;
  }
  return typeof snapshot.identity.viewKey === 'string' && snapshot.identity.viewKey.length > 0
    ? snapshot.identity.viewKey
    : null;
}

function isSnapshotRevoked(snapshot: NimiAppSessionSnapshot | undefined): boolean {
  if (!snapshot) {
    return false;
  }
  return (
    Boolean(snapshot.pendingRevocation) ||
    REVOCATION_REASON_CODES.has(snapshot.issue?.reasonCode ?? '')
  );
}

/**
 * Resolves a unified stable viewKey across Hosted Web and Desktop:
 * - Prefer an explicit viewKey (e.g. `nimi:scope-change` `detail.viewKey`).
 * - Otherwise prefer `shell.snapshot.webView.viewKey` when present and matching `scope`
 *   (or when `scope` is null, honoring a retained webView across transient disconnects).
 * - Otherwise fall back to `scope.viewKey` (Desktop where `webView === null`).
 * - NEVER falls back to `snapshot.identity.viewKey`, which is a separate namespace.
 */
export function resolveStableViewKey(
  shell: NimiShellElement | null | undefined,
  scope: NimiAppScope | null | undefined,
  explicitViewKey?: string | null
): string | null {
  if (typeof explicitViewKey === 'string' && explicitViewKey.length > 0) {
    return explicitViewKey;
  }
  const webView = shell?.snapshot?.webView ?? null;
  if (webView?.viewKey) {
    if (!scope) {
      return webView.viewKey;
    }
    const snapshotRuntime = shell?.snapshot?.runtime;
    const matchesScope =
      webView.scope === scope ||
      (webView.scope != null && webView.scope.viewKey === scope.viewKey) ||
      (webView.scope == null &&
        (shell?.scope === scope ||
          (snapshotRuntime?.status === 'connected' && snapshotRuntime.scope === scope)));
    if (matchesScope) {
      return webView.viewKey;
    }
  }
  return scope?.viewKey ?? null;
}

/**
 * Resolves the stable storage/session viewKey for a live `NimiAppScope` using
 * the currently attached `<nimi-shell>` (if any).
 */
export function resolveNimiScopeViewKey(scope: NimiAppScope): string {
  const shell = getActiveShell();
  if (scope === activeScope && activeViewKey !== null && !shell?.snapshot?.webView?.viewKey) {
    return activeViewKey;
  }
  return resolveStableViewKey(shell, scope) ?? scope.viewKey;
}

export async function guardNimiRuntime(
  options: NimiRequireRuntimeOptions
): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime;
  const result = await fn(options);
  if (result.ok) {
    const shell = getActiveShell();
    const resolvedViewKey = resolveNimiScopeViewKey(result.scope);
    const nextIdentityViewKey = readIdentityViewKey(shell?.snapshot);
    const identitySwitched =
      activeIdentityViewKey !== null &&
      nextIdentityViewKey !== null &&
      activeIdentityViewKey !== nextIdentityViewKey;
    if ((activeViewKey !== null && activeViewKey !== resolvedViewKey) || identitySwitched) {
      notifyCleared('Nimi account switched');
    }
    revocationCleared = false;
    lastDisconnectReason = null;
    activeScope = result.scope;
    activeViewKey = resolvedViewKey;
    if (nextIdentityViewKey !== null) {
      activeIdentityViewKey = nextIdentityViewKey;
    }
  }
  return result;
}

/** Register an abort/cancel hook for an in-flight AI or storage operation. */
export function registerActiveNimiOperation(abortFn: (reason: string) => void): () => void {
  activeOperations.add(abortFn);
  return () => {
    activeOperations.delete(abortFn);
  };
}

export function getActiveNimiOperationCount(): number {
  return activeOperations.size;
}

export function abortAllActiveNimiOperations(reason: string): void {
  const ops = [...activeOperations];
  activeOperations.clear();
  for (const abortFn of ops) {
    try {
      abortFn(reason);
    } catch {
      // Best-effort abort during teardown or revocation.
    }
  }
}

export function onNimiSessionCleared(listener: ClearListener): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

export function subscribeNimiSession(listener: SessionListener): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function getNimiSessionState(): NimiSessionState {
  return sessionState;
}

export function isSlotReady(slotId: string): boolean {
  const shell = attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
  if (shell && typeof shell.getSlotState === 'function') {
    return isNimiSlotReady(shell.getSlotState(slotId));
  }
  return sessionState.slotModels[slotId]?.ready ?? false;
}

/**
 * Returns the active passive scope if connected and non-aborted.
 * Never prompts or opens Nimi Center.
 */
export function getPassiveNimiScope(): NimiAppScope | null {
  if (activeScope && !activeScope.signal.aborted) {
    return activeScope;
  }
  const shell = attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
  const scope = shell?.scope ?? null;
  if (scope && !scope.signal.aborted) {
    return scope;
  }
  return null;
}

function emitState(next: NimiSessionState): void {
  sessionState = next;
  for (const listener of sessionListeners) {
    try {
      listener(sessionState);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function notifyCleared(reason: string): void {
  abortAllActiveNimiOperations(reason);
  for (const listener of clearListeners) {
    try {
      listener(reason);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function readSlotModels(
  shell: NimiShellElement | null
): Record<string, NimiSlotModelSummary> {
  if (!shell || typeof shell.getSlotState !== 'function') {
    return {};
  }
  const result: Record<string, NimiSlotModelSummary> = {};
  for (const slotId of [MAIN_SLOT_ID, ILLUSTRATION_SLOT_ID] as const) {
    const state = shell.getSlotState(slotId);
    if (state) {
      result[slotId] = {
        modelName: state.modelName,
        source: state.source,
        posture: state.posture,
        ready: isNimiSlotReady(state),
      };
    }
  }
  return result;
}

function isExplicitScopeClear(detail: {
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}): boolean {
  if (detail.reason === 'signed-out' || detail.reason === 'revoked') {
    return true;
  }
  if (detail.retained === true || detail.reason === 'transient-disconnect') {
    return false;
  }
  return (
    detail.retained === false ||
    detail.reason === 'manual-disconnect' ||
    detail.reason === 'session-changed'
  );
}

function resolveAccountLabel(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot) {
    return null;
  }
  if (snapshot.identity.status === 'signed-in') {
    return snapshot.identity.user?.displayName ?? snapshot.identity.user?.handle ?? 'Nimi PC';
  }
  return null;
}

function syncFromShell(shell: NimiShellElement): void {
  const revoked = isSnapshotRevoked(shell.snapshot);
  const scope = !revoked && shell.scope && !shell.scope.signal.aborted ? shell.scope : null;
  const nextViewKey = revoked ? null : resolveStableViewKey(shell, scope);
  const nextIdentityViewKey = revoked ? null : readIdentityViewKey(shell.snapshot);
  const prevViewKey = activeViewKey;
  const identitySwitched =
    activeIdentityViewKey !== null &&
    nextIdentityViewKey !== null &&
    activeIdentityViewKey !== nextIdentityViewKey;

  if (
    revoked &&
    (!revocationCleared || prevViewKey !== null || activeScope !== null || sessionState.connected)
  ) {
    notifyCleared('Nimi session revoked');
  } else if (
    !revoked &&
    ((prevViewKey !== null && prevViewKey !== nextViewKey) || identitySwitched)
  ) {
    notifyCleared(nextViewKey ? 'Nimi account switched' : 'Nimi session cleared');
  }

  revocationCleared = revoked;
  if (revoked) {
    lastDisconnectReason = 'revoked';
  } else if (scope) {
    lastDisconnectReason = null;
  } else if (
    shell.snapshot?.runtime?.status === 'disconnected' &&
    shell.snapshot.runtime.reason
  ) {
    lastDisconnectReason = shell.snapshot.runtime.reason;
  }
  activeScope = scope;
  activeViewKey = nextViewKey;
  activeIdentityViewKey = nextIdentityViewKey;
  emitState({
    nimiMode: isNimiRuntimeBuild(),
    connected: Boolean(scope),
    viewKey: nextViewKey,
    accountLabel:
      scope || nextViewKey ? (resolveAccountLabel(shell.snapshot) ?? 'Nimi PC') : null,
    slotModels: revoked ? {} : readSlotModels(shell),
  });
}

export function attachNimiShell(shell: NimiShellElement): void {
  if (attachedShell === shell) {
    return;
  }
  attachedShell = shell;
  syncFromShell(shell);

  shell.addEventListener('nimi:ready', () => {
    syncFromShell(shell);
  });

  shell.addEventListener('nimi:slot-change', () => {
    emitState({ ...sessionState, slotModels: readSlotModels(shell) });
  });

  shell.addEventListener('nimi:scope-change', (event) => {
    const detail = event.detail;
    const nextScope = detail?.scope ?? null;
    const prevViewKey = activeViewKey;
    const hadActiveSession =
      activeViewKey !== null || activeScope !== null || sessionState.connected;
    if (!nextScope || nextScope.signal.aborted) {
      activeScope = null;
      if (isExplicitScopeClear(detail ?? {})) {
        const reason = detail?.reason;
        const alreadyRevocationCleared =
          reason === 'revoked' && revocationCleared && !hadActiveSession;
        activeViewKey = null;
        if (reason === 'revoked') {
          revocationCleared = true;
          lastDisconnectReason = 'revoked';
          activeIdentityViewKey = null;
        } else if (reason === 'signed-out') {
          revocationCleared = false;
          lastDisconnectReason = 'signed-out';
          activeIdentityViewKey = null;
        } else if (reason === 'manual-disconnect') {
          lastDisconnectReason = 'manual-disconnect';
        } else {
          lastDisconnectReason = reason ?? 'disconnected';
        }
        const clearReason =
          reason === 'revoked'
            ? 'Nimi session revoked'
            : reason === 'signed-out'
              ? 'Nimi session signed out'
              : 'Nimi session disconnected';
        if (!alreadyRevocationCleared) {
          notifyCleared(clearReason);
        }
        emitState({
          nimiMode: isNimiRuntimeBuild(),
          connected: false,
          viewKey: null,
          accountLabel: null,
          slotModels:
            reason === 'revoked' || reason === 'signed-out' ? {} : readSlotModels(shell),
        });
      } else {
        const nextRetainedViewKey =
          resolveStableViewKey(shell, null, detail?.viewKey) ??
          nextScope?.viewKey ??
          activeViewKey;
        if (
          prevViewKey !== null &&
          nextRetainedViewKey !== null &&
          prevViewKey !== nextRetainedViewKey
        ) {
          notifyCleared('Nimi account switched');
        } else {
          abortAllActiveNimiOperations('Nimi session temporarily disconnected');
        }
        activeViewKey = nextRetainedViewKey;
        lastDisconnectReason = detail?.reason ?? 'transient-disconnect';
        emitState({
          nimiMode: isNimiRuntimeBuild(),
          connected: false,
          viewKey: activeViewKey,
          accountLabel: sessionState.accountLabel,
          slotModels: readSlotModels(shell),
        });
      }
      return;
    }
    const nextViewKey =
      resolveStableViewKey(shell, nextScope, detail?.viewKey) ?? nextScope.viewKey;
    const nextIdentityViewKey = readIdentityViewKey(shell.snapshot);
    const identitySwitched =
      activeIdentityViewKey !== null &&
      nextIdentityViewKey !== null &&
      activeIdentityViewKey !== nextIdentityViewKey;
    if ((prevViewKey !== null && prevViewKey !== nextViewKey) || identitySwitched) {
      notifyCleared('Nimi account switched');
    }
    revocationCleared = false;
    lastDisconnectReason = null;
    activeScope = nextScope;
    activeViewKey = nextViewKey;
    if (nextIdentityViewKey !== null) {
      activeIdentityViewKey = nextIdentityViewKey;
    }
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: true,
      viewKey: nextViewKey,
      accountLabel: resolveAccountLabel(shell.snapshot) ?? 'Nimi PC',
      slotModels: readSlotModels(shell),
    });
  });

  shell.addEventListener('nimi:revoked', () => {
    const hadActiveSession =
      activeViewKey !== null || activeScope !== null || sessionState.connected;
    const alreadyRevocationCleared = revocationCleared && !hadActiveSession;
    revocationCleared = true;
    lastDisconnectReason = 'revoked';
    activeScope = null;
    activeViewKey = null;
    activeIdentityViewKey = null;
    if (!alreadyRevocationCleared) {
      notifyCleared('Nimi session revoked');
    }
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      viewKey: null,
      accountLabel: null,
      slotModels: {},
    });
  });

  shell.addEventListener('nimi:state-change', (event) => {
    const snapshot = event.detail.snapshot;
    const hadActiveSession =
      activeViewKey !== null || activeScope !== null || sessionState.connected;
    const wasRevoked = revocationCleared;
    const lastReason = lastDisconnectReason;
    const isRevoked = isSnapshotRevoked(snapshot);

    // Check revocation (pendingRevocation or revocation reason codes) BEFORE explicit signed-out
    // so a same-tick revocation is never prematurely unlocked.
    if (isRevoked) {
      if (!wasRevoked || hadActiveSession || Object.keys(sessionState.slotModels).length > 0) {
        revocationCleared = true;
        lastDisconnectReason = 'revoked';
        activeScope = null;
        activeViewKey = null;
        activeIdentityViewKey = null;
        notifyCleared('Nimi session revoked');
        emitState({
          nimiMode: isNimiRuntimeBuild(),
          connected: false,
          viewKey: null,
          accountLabel: null,
          slotModels: {},
        });
      } else {
        revocationCleared = true;
        lastDisconnectReason = 'revoked';
      }
      return;
    }

    const runtimeSignedOut =
      snapshot.runtime?.status === 'disconnected' && snapshot.runtime.reason === 'signed-out';
    const cleanSignedOutFollowUp =
      !snapshot.pendingRevocation &&
      !snapshot.issue &&
      snapshot.identity?.status === 'signed-out' &&
      (wasRevoked || lastReason === 'manual-disconnect');
    const explicitSignedOut = runtimeSignedOut || cleanSignedOutFollowUp;
    const identitySignedOut = snapshot.identity?.status === 'signed-out';

    if (explicitSignedOut || (identitySignedOut && hadActiveSession)) {
      const shouldNotify =
        hadActiveSession ||
        wasRevoked ||
        lastReason === 'manual-disconnect' ||
        (runtimeSignedOut && lastReason !== 'signed-out') ||
        Object.keys(sessionState.slotModels).length > 0 ||
        sessionState.accountLabel !== null;

      revocationCleared = false;
      lastDisconnectReason = 'signed-out';
      activeScope = null;
      activeViewKey = null;
      activeIdentityViewKey = null;

      if (shouldNotify) {
        notifyCleared('Nimi session signed out');
      }
      emitState({
        nimiMode: isNimiRuntimeBuild(),
        connected: false,
        viewKey: null,
        accountLabel: null,
        slotModels: {},
      });
      return;
    }

    if (
      snapshot.runtime?.status === 'disconnected' &&
      snapshot.runtime.reason === 'manual-disconnect'
    ) {
      lastDisconnectReason = 'manual-disconnect';
    }

    if (snapshot.identity?.status === 'signed-in') {
      const nextScope =
        snapshot.runtime?.status === 'connected' && !snapshot.runtime.scope.signal.aborted
          ? snapshot.runtime.scope
          : snapshot.webView?.scope && !snapshot.webView.scope.signal.aborted
            ? snapshot.webView.scope
            : null;
      const nextViewKey =
        snapshot.webView?.viewKey ??
        (snapshot.runtime?.status === 'connected' && !snapshot.runtime.scope.signal.aborted
          ? snapshot.runtime.scope.viewKey
          : null);
      const nextIdentityViewKey = readIdentityViewKey(snapshot);
      const viewSwitched =
        activeViewKey !== null && nextViewKey !== null && nextViewKey !== activeViewKey;
      const identitySwitched =
        activeIdentityViewKey !== null &&
        nextIdentityViewKey !== null &&
        nextIdentityViewKey !== activeIdentityViewKey;

      if (viewSwitched || identitySwitched) {
        revocationCleared = false;
        lastDisconnectReason = null;
        activeScope = nextScope;
        activeViewKey = nextViewKey;
        if (nextIdentityViewKey !== null) {
          activeIdentityViewKey = nextIdentityViewKey;
        }
        notifyCleared('Nimi account switched');
        emitState({
          nimiMode: isNimiRuntimeBuild(),
          connected: Boolean(activeScope),
          viewKey: activeViewKey,
          accountLabel: resolveAccountLabel(snapshot) ?? 'Nimi PC',
          slotModels: readSlotModels(shell),
        });
        return;
      }

      if (nextIdentityViewKey !== null && activeIdentityViewKey === null) {
        activeIdentityViewKey = nextIdentityViewKey;
      }
    }
  });

  shell.addEventListener('nimi:disconnected', (event) => {
    const retained = event.detail?.retained === true;
    const manual = event.detail?.manual === true;
    const hadActiveSession =
      activeViewKey !== null || activeScope !== null || sessionState.connected;
    activeScope = null;
    if (!retained) {
      activeViewKey = null;
      if (manual) {
        lastDisconnectReason = 'manual-disconnect';
      } else if (
        lastDisconnectReason !== 'revoked' &&
        lastDisconnectReason !== 'manual-disconnect'
      ) {
        lastDisconnectReason = 'disconnected';
      }
      if (hadActiveSession) {
        notifyCleared('Nimi PC disconnected');
      } else {
        abortAllActiveNimiOperations('Nimi PC disconnected');
      }
    } else {
      lastDisconnectReason = 'transient-disconnect';
      abortAllActiveNimiOperations('Nimi PC disconnected');
    }
    emitState({
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      viewKey: activeViewKey,
      accountLabel: retained ? sessionState.accountLabel : null,
      slotModels: readSlotModels(shell),
    });
  });
}

/**
 * Passive startup hook: attaches to `<nimi-shell>` when present without ever
 * triggering sign-in, opening Nimi Center, or delaying initial whiteboard render.
 */
export function initNimiLifecycle(): void {
  if (initialized) {
    return;
  }
  initialized = true;
  const nimiMode = isNimiRuntimeBuild();
  emitState({ ...sessionState, nimiMode });
  if (!nimiMode || typeof document === 'undefined') {
    return;
  }

  const existing = getNimiShell();
  if (existing) {
    attachNimiShell(existing);
    return;
  }

  void waitForNimiShell({ timeoutMs: 15_000 })
    .then((shell) => attachNimiShell(shell))
    .catch(() => {
      // Guest-preview remains fully usable even if shell element is absent.
    });
}

/** Reset internal singleton state between isolated unit tests. */
export function resetNimiLifecycleForTests(): void {
  abortAllActiveNimiOperations('test-reset');
  initialized = false;
  attachedShell = null;
  activeScope = null;
  activeViewKey = null;
  activeIdentityViewKey = null;
  revocationCleared = false;
  lastDisconnectReason = null;
  customRequireRuntime = null;
  sessionListeners.clear();
  sessionState = {
    nimiMode: false,
    connected: false,
    viewKey: null,
    accountLabel: null,
    slotModels: {},
  };
}
