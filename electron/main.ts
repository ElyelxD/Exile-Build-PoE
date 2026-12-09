import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, screen, shell, Tray } from "electron";
import type { Rectangle } from "electron";
import { autoUpdater } from "electron-updater";
import { isSupportedLocale, loadLocale, saveLocale, t } from "./i18n";

type ShortcutName =
  | "next-tab"
  | "prev-tab"
  | "mark-objective"
  | "toggle-pin"
  | "adjust-level";

type HotkeyAction = ShortcutName | "toggle-overlay";

type HotkeyConfig = Record<HotkeyAction, string>;

/** Config plus the actions the OS refused to bind, so the renderer can flag them. */
interface HotkeyState {
  config: HotkeyConfig;
  failed: HotkeyAction[];
}

const DEFAULT_HOTKEYS: HotkeyConfig = {
  "toggle-overlay": "CommandOrControl+Shift+O",
  "next-tab": "CommandOrControl+Shift+]",
  "prev-tab": "CommandOrControl+Shift+[",
  "mark-objective": "CommandOrControl+Shift+M",
  "toggle-pin": "CommandOrControl+Shift+P",
  "adjust-level": "CommandOrControl+Shift+L",
};

type ImportSourceType = "link" | "code" | "file";

interface PersistedWindowState {
  mainBounds?: Rectangle;
  overlayBounds?: Rectangle;
}

type PoeAssetStatus =
  | "idle"
  | "ready"
  | "missing-install"
  | "missing-extractor"
  | "syncing"
  | "error";

interface PoeAssetsState {
  installPath?: string;
  extractorPath?: string;
  cacheDir?: string;
  extractorName?: string;
  manifestPath?: string;
  status: PoeAssetStatus;
  lastSyncAt?: string;
  lastError?: string;
}

const WINDOW_STATE_FLUSH_DELAY_MS = 300;
const OVERLAY_SETTLE_DELAY_MS = 150;
const OVERLAY_MIN_SIZE = { width: 430, height: 500 };

let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let isQuitting = false;
let poeAssetsSyncPromise: Promise<PoeAssetsState> | null = null;
let cachedWindowState: PersistedWindowState | null = null;
let pendingWindowStateFlush: NodeJS.Timeout | null = null;
let pendingOverlaySettle: NodeJS.Timeout | null = null;
/**
 * Full-size bounds to restore while the overlay is collapsed to its minibar, null
 * while it is expanded. The window itself shrinks to the minibar: a transparent
 * area is still part of the window, so it would keep catching clicks meant for the
 * game underneath.
 */
let overlayExpandedBounds: Rectangle | null = null;
/**
 * Whether the user asked for the overlay to be on screen. The overlay starts hidden;
 * only the hotkey, the tray and the main window's button show it.
 */
let overlayRequestedVisible = false;
let hotkeyState: HotkeyState = { config: { ...DEFAULT_HOTKEYS }, failed: [] };

const devServerUrl = process.env.VITE_DEV_SERVER_URL ?? "http://127.0.0.1:5173";

function stateFilePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function hotkeysFilePath() {
  return path.join(app.getPath("userData"), "hotkeys.json");
}

function readHotkeys(): HotkeyConfig {
  try {
    const data = JSON.parse(fs.readFileSync(hotkeysFilePath(), "utf8"));
    return { ...DEFAULT_HOTKEYS, ...data };
  } catch {
    return { ...DEFAULT_HOTKEYS };
  }
}

function saveHotkeys(config: HotkeyConfig) {
  fs.writeFileSync(hotkeysFilePath(), JSON.stringify(config, null, 2));
}

function poeAssetsStateFilePath() {
  return path.join(app.getPath("userData"), "poe-assets-state.json");
}

function poeAssetsCacheDirPath() {
  return path.join(app.getPath("userData"), "poe-assets-cache");
}

function poeAssetsManifestPath() {
  return path.join(poeAssetsCacheDirPath(), "manifest.json");
}

function readWindowState(): PersistedWindowState {
  if (!cachedWindowState) {
    try {
      cachedWindowState = JSON.parse(
        fs.readFileSync(stateFilePath(), "utf8"),
      ) as PersistedWindowState;
    } catch {
      cachedWindowState = {};
    }
  }

  return cachedWindowState;
}

function flushWindowState() {
  if (pendingWindowStateFlush) {
    clearTimeout(pendingWindowStateFlush);
    pendingWindowStateFlush = null;
  }

  if (!cachedWindowState) {
    return;
  }

  fs.mkdirSync(path.dirname(stateFilePath()), { recursive: true });
  fs.writeFileSync(stateFilePath(), JSON.stringify(cachedWindowState, null, 2), "utf8");
}

/**
 * Move/resize fire dozens of times per second while a window is being dragged.
 * Writing on every tick blocked the main process on a readFileSync + writeFileSync
 * pair each time, so the state lives in memory and is flushed once the user
 * settles — and unconditionally on shutdown, so nothing is lost.
 */
function writeWindowState(partial: PersistedWindowState) {
  cachedWindowState = { ...readWindowState(), ...partial };

  if (pendingWindowStateFlush) {
    return;
  }

  pendingWindowStateFlush = setTimeout(() => {
    pendingWindowStateFlush = null;
    flushWindowState();
  }, WINDOW_STATE_FLUSH_DELAY_MS);
}

function defaultPoeAssetsState(): PoeAssetsState {
  return {
    cacheDir: poeAssetsCacheDirPath(),
    manifestPath: poeAssetsManifestPath(),
    status: "idle",
  };
}

function readPoeAssetsState(): PoeAssetsState {
  try {
    return {
      ...defaultPoeAssetsState(),
      ...(JSON.parse(fs.readFileSync(poeAssetsStateFilePath(), "utf8")) as Partial<PoeAssetsState>),
    };
  } catch {
    return defaultPoeAssetsState();
  }
}

function writePoeAssetsState(partial: Partial<PoeAssetsState>) {
  const nextState = {
    ...readPoeAssetsState(),
    ...partial,
    cacheDir: poeAssetsCacheDirPath(),
    manifestPath: poeAssetsManifestPath(),
  };

  fs.mkdirSync(path.dirname(poeAssetsStateFilePath()), { recursive: true });
  fs.mkdirSync(poeAssetsCacheDirPath(), { recursive: true });
  fs.writeFileSync(poeAssetsStateFilePath(), JSON.stringify(nextState, null, 2), "utf8");
  return nextState;
}

function looksLikePoeInstallDirectory(candidatePath: string) {
  if (!candidatePath) {
    return false;
  }

  const expectedEntries = [
    "PathOfExile.exe",
    "PathOfExileSteam.exe",
    "Content.ggpk",
    path.join("Bundles2", "_.index.bin"),
    path.join("Bundles2", "Index.bin"),
  ];

  return expectedEntries.some((entry) => fs.existsSync(path.join(candidatePath, entry)));
}

function candidatePoeInstallPaths() {
  const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA ?? "";

  return [
    path.join(programFilesX86, "Grinding Gear Games", "Path of Exile"),
    path.join(programFiles, "Grinding Gear Games", "Path of Exile"),
    path.join(programFilesX86, "Steam", "steamapps", "common", "Path of Exile"),
    path.join(programFiles, "Steam", "steamapps", "common", "Path of Exile"),
    localAppData ? path.join(localAppData, "Programs", "Path of Exile") : "",
  ].filter(Boolean);
}

function detectPoeInstallPath() {
  if (process.platform !== "win32") {
    return undefined;
  }

  return candidatePoeInstallPaths().find((candidatePath) =>
    looksLikePoeInstallDirectory(candidatePath),
  );
}

function ensurePoeAssetsState() {
  const currentState = readPoeAssetsState();

  if (currentState.installPath && looksLikePoeInstallDirectory(currentState.installPath)) {
    return currentState;
  }

  const detectedInstallPath = detectPoeInstallPath();

  if (!detectedInstallPath) {
    return currentState;
  }

  return writePoeAssetsState({
    installPath: detectedInstallPath,
    status: currentState.status === "idle" ? "missing-extractor" : currentState.status,
  });
}

function hasReadyPoeAssetManifest(state: PoeAssetsState) {
  return Boolean(state.manifestPath && fs.existsSync(state.manifestPath));
}

function shouldAutoSyncPoeAssets(state: PoeAssetsState) {
  if (!state.installPath || !looksLikePoeInstallDirectory(state.installPath)) {
    return false;
  }

  if (state.status === "syncing") {
    return false;
  }

  if (state.status === "ready" && hasReadyPoeAssetManifest(state)) {
    return false;
  }

  return true;
}

function miningScriptPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "scripts", "mine_poe_assets.py");
  }

  return path.join(app.getAppPath(), "scripts", "mine_poe_assets.py");
}

function getPythonCommand() {
  if (process.platform === "win32") {
    return {
      command: "py",
      args: ["-3"],
    };
  }

  return {
    command: "python3",
    args: [],
  };
}

async function runPoeAssetMining(state: PoeAssetsState) {
  if (!state.installPath || !looksLikePoeInstallDirectory(state.installPath)) {
    return writePoeAssetsState({
      status: "missing-install",
      lastError: t("electron.setPoeFolder"),
    });
  }

  const scriptPath = miningScriptPath();

  if (!fs.existsSync(scriptPath)) {
    return writePoeAssetsState({
      status: "error",
      lastError: t("electron.miningScriptNotFound"),
    });
  }

  const syncingState = writePoeAssetsState({
    installPath: state.installPath,
    extractorPath: state.extractorPath,
    status: "syncing",
    lastError: undefined,
  });

  const python = getPythonCommand();
  const args = [
    ...python.args,
    scriptPath,
    "--poe-dir",
    syncingState.installPath!,
    "--out-dir",
    poeAssetsCacheDirPath(),
  ];

  if (syncingState.extractorPath) {
    args.push("--lib-path", syncingState.extractorPath);
  }

  return await new Promise<PoeAssetsState>((resolve) => {
    execFile(
      python.command,
      args,
      {
        // Not app.getAppPath(): once packaged that resolves to app.asar, which is
        // a file, and spawning with a non-directory cwd fails with ENOENT.
        // Every path handed to the script is absolute, so cwd only needs to exist.
        cwd: app.getPath("userData"),
        env: process.env,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const output = `${stdout}`.trim() || `${stderr}`.trim();
        let result: Partial<PoeAssetsState> = {};

        try {
          result = output ? (JSON.parse(output) as Partial<PoeAssetsState>) : {};
        } catch {
          result = {
            status: "error",
            lastError: output || error?.message || t("electron.miningFailed"),
          };
        }

        if (error && !result.status) {
          result.status = "error";
          result.lastError = output || error.message;
        }

        const nextState = writePoeAssetsState({
          installPath: syncingState.installPath,
          extractorPath: syncingState.extractorPath,
          status: result.status ?? "error",
          extractorName: result.extractorName,
          lastSyncAt: result.status === "ready" ? new Date().toISOString() : syncingState.lastSyncAt,
          lastError: result.lastError,
        });

        resolve(nextState);
      },
    );
  });
}

function queueAutomaticPoeAssetSync(force = false) {
  const state = ensurePoeAssetsState();

  if (!force && !shouldAutoSyncPoeAssets(state)) {
    return poeAssetsSyncPromise ?? Promise.resolve(state);
  }

  if (poeAssetsSyncPromise) {
    return poeAssetsSyncPromise;
  }

  poeAssetsSyncPromise = runPoeAssetMining(state).finally(() => {
    poeAssetsSyncPromise = null;
  });

  return poeAssetsSyncPromise;
}

function loadRendererWindow(window: BrowserWindow, hash = "") {
  if (!app.isPackaged) {
    const url = hash ? `${devServerUrl}/#${hash}` : devServerUrl;
    void window.loadURL(url);
    return;
  }

  const indexPath = path.join(__dirname, "../dist/index.html");
  void window.loadFile(indexPath, { hash });
}

function trayIconPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "tray-icon.ico");
  }

  return path.join(app.getAppPath(), "build/icon.ico");
}

function isExternalHttpUrl(value: string) {
  return /^https?:\/\//i.test(value);
}

function attachExternalLinkHandlers(window: BrowserWindow) {
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) {
      void shell.openExternal(url);
    }

    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (!isExternalHttpUrl(url)) {
      return;
    }

    event.preventDefault();
    void shell.openExternal(url);
  });
}

function isPobXml(value: string) {
  return /<PathOfBuilding2?[\s>]/i.test(value) || /<Build[\s>]/i.test(value);
}

function assertPobXml(value: string) {
  const normalized = value.trim();

  if (!isPobXml(normalized)) {
    throw new Error(t("electron.invalidPobContent"));
  }

  return normalized;
}

function decodePobCodeToXml(code: string) {
  const cleaned = code.replace(/\s+/g, "").trim();

  if (!cleaned) {
    throw new Error(t("electron.emptyPobCode"));
  }

  const normalizedBase64 = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const paddedBase64 = normalizedBase64.padEnd(
    normalizedBase64.length + ((4 - (normalizedBase64.length % 4)) % 4),
    "=",
  );
  const compressed = Buffer.from(paddedBase64, "base64");

  if (compressed.length === 0) {
    throw new Error(t("electron.decodeFailed"));
  }

  const attempts = [inflateRawSync, inflateSync, gunzipSync];

  for (const inflate of attempts) {
    try {
      const xml = inflate(compressed).toString("utf8");

      if (isPobXml(xml)) {
        return xml;
      }
    } catch {
      continue;
    }
  }

  throw new Error(t("electron.decompressFailed"));
}

function normalizePobLink(rawLink: string) {
  const trimmed = rawLink.trim();
  const normalizedInput = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(normalizedInput);
  const hostname = url.hostname.toLowerCase();

  if (hostname === "pobb.in" || hostname === "www.pobb.in") {
    const pathParts = url.pathname.split("/").filter(Boolean);

    if (pathParts.at(-1) !== "raw") {
      pathParts.push("raw");
    }

    url.pathname = `/${pathParts.join("/")}`;
    url.search = "";
    url.hash = "";
    return url.toString();
  }

  // Mobalytics serves its build pages behind a browser challenge and keeps the PoB
  // export behind a button, so there is nothing a plain request can read.
  if (hostname === "mobalytics.gg" || hostname.endsWith(".mobalytics.gg")) {
    throw new Error(t("electron.mobalyticsLink"));
  }

  if (hostname === "pastebin.com" || hostname === "www.pastebin.com") {
    const pasteId = url.pathname.split("/").filter(Boolean).at(-1);

    if (!pasteId) {
      throw new Error(t("electron.invalidPastebinLink"));
    }

    return `https://pastebin.com/raw/${pasteId}`;
  }

  return url.toString();
}

async function resolvePobSource(sourceType: ImportSourceType, sourceValue: string) {
  const trimmed = sourceValue.trim();

  if (!trimmed) {
    throw new Error(t("electron.emptyImport"));
  }

  if (sourceType === "file") {
    return assertPobXml(trimmed);
  }

  if (sourceType === "code") {
    return isPobXml(trimmed) ? assertPobXml(trimmed) : decodePobCodeToXml(trimmed);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  // Outside the try below: a link the app cannot use has its own message, which
  // must not be reported as a network failure.
  let link: string;
  try {
    link = normalizePobLink(trimmed);
  } catch (error: unknown) {
    clearTimeout(timeout);
    // `new URL` rejecting the input keeps the message it always had.
    throw error instanceof TypeError ? new Error(t("electron.networkError")) : error;
  }

  let response: Response;
  try {
    response = await fetch(link, {
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (err: unknown) {
    clearTimeout(timeout);
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(t("electron.networkTimeout"));
    }
    throw new Error(t("electron.networkError"));
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new Error(t("electron.downloadFailed", { status: response.status }));
  }

  const downloaded = (await response.text()).trim();

  return isPobXml(downloaded)
    ? assertPobXml(downloaded)
    : decodePobCodeToXml(downloaded);
}

function saveBounds(key: "mainBounds" | "overlayBounds", window: BrowserWindow) {
  if (window.isDestroyed()) {
    return;
  }

  const bounds = key === "overlayBounds" ? persistableOverlayBounds(window) : window.getBounds();

  if (key === "mainBounds") {
    writeWindowState({ mainBounds: bounds });
    return;
  }

  writeWindowState({ overlayBounds: bounds });
}

/**
 * While collapsed, what is worth remembering is the full panel at the minibar's
 * current position — never the minibar's own size, or the next start would open a
 * sliver of a window.
 */
function persistableOverlayBounds(window: BrowserWindow): Rectangle {
  const current = window.getBounds();

  return overlayExpandedBounds
    ? normalizeOverlayBounds({ ...overlayExpandedBounds, x: current.x, y: current.y })
    : normalizeOverlayBounds(current);
}

function getPrimaryWorkArea() {
  return screen.getPrimaryDisplay();
}

interface OverlaySizeHint {
  width?: number;
  height?: number;
}

function getPrimaryWorkAreaBounds() {
  return getPrimaryWorkArea().workArea;
}

function clampBoundsToPrimaryDisplay(bounds: Rectangle, minimum: OverlaySizeHint = OVERLAY_MIN_SIZE): Rectangle {
  const { x, y, width, height } = getPrimaryWorkAreaBounds();
  const minimumWidth = Math.min(minimum.width ?? OVERLAY_MIN_SIZE.width, width);
  const minimumHeight = Math.min(minimum.height ?? OVERLAY_MIN_SIZE.height, height);
  const clampedWidth = Math.min(Math.max(bounds.width, minimumWidth), width);
  const clampedHeight = Math.min(Math.max(bounds.height, minimumHeight), height);

  return {
    width: clampedWidth,
    height: clampedHeight,
    x: Math.min(Math.max(bounds.x, x), x + width - clampedWidth),
    y: Math.min(Math.max(bounds.y, y), y + height - clampedHeight),
  };
}

function areBoundsEqual(left: Rectangle, right: Rectangle) {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function isBoundsInsideArea(bounds: Rectangle, area: Rectangle) {
  return (
    bounds.x >= area.x &&
    bounds.y >= area.y &&
    bounds.x + bounds.width <= area.x + area.width &&
    bounds.y + bounds.height <= area.y + area.height
  );
}

function getRectIntersectionArea(left: Rectangle, right: Rectangle) {
  const overlapWidth = Math.max(
    0,
    Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x),
  );
  const overlapHeight = Math.max(
    0,
    Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y),
  );

  return overlapWidth * overlapHeight;
}

function normalizeOverlayBounds(bounds: Rectangle, minimum: OverlaySizeHint = OVERLAY_MIN_SIZE) {
  const primaryDisplay = getPrimaryWorkArea();
  const primaryBounds = primaryDisplay.workArea;
  const clampedBounds = clampBoundsToPrimaryDisplay(bounds, minimum);

  if (isBoundsInsideArea(bounds, primaryBounds)) {
    return clampedBounds;
  }

  const matchingDisplay = screen.getDisplayMatching(bounds);
  const overlapWithPrimary = getRectIntersectionArea(bounds, primaryBounds);

  if (matchingDisplay.id === primaryDisplay.id && overlapWithPrimary > 0) {
    return clampedBounds;
  }

  return getCenteredOverlayBounds(
    {
      width: clampedBounds.width,
      height: clampedBounds.height,
    },
    minimum,
  );
}

function getCenteredOverlayBounds(size?: OverlaySizeHint, minimum: OverlaySizeHint = OVERLAY_MIN_SIZE): Rectangle {
  const { x, y, width, height } = getPrimaryWorkAreaBounds();
  const overlayWidth = size?.width ?? 450;
  const overlayHeight = size?.height ?? 540;

  return clampBoundsToPrimaryDisplay(
    {
      width: overlayWidth,
      height: overlayHeight,
      x: Math.round(x + (width - overlayWidth) / 2),
      y: Math.round(y + (height - overlayHeight) / 2),
    },
    minimum,
  );
}

function getInitialOverlayBounds(persisted: PersistedWindowState) {
  const persistedOverlayBounds = persisted.overlayBounds;
  const overlaySizeHint: OverlaySizeHint = {
    width: persistedOverlayBounds?.width,
    height: persistedOverlayBounds?.height,
  };

  if (persistedOverlayBounds) {
    return normalizeOverlayBounds(persistedOverlayBounds);
  }

  return getCenteredOverlayBounds(overlaySizeHint);
}

function setOverlayBounds(nextBounds: Rectangle) {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }

  const normalizedBounds = normalizeOverlayBounds(nextBounds, currentOverlayMinimum());
  const currentBounds = overlayWindow.getBounds();

  if (areBoundsEqual(currentBounds, normalizedBounds)) {
    return;
  }

  overlayWindow.setBounds(normalizedBounds);
}

/**
 * Re-clamping on every move event fought the user's drag, and the old
 * re-entrancy flag could not prevent it: setBounds emits its own move event,
 * which Windows delivers asynchronously, long after a synchronous flag was
 * cleared. Instead we wait for the drag to settle and normalize once.
 *
 * The follow-up event that setBounds triggers schedules one more pass, which is
 * a no-op because normalizing already-normalized bounds is idempotent.
 */
function scheduleOverlaySettle() {
  if (pendingOverlaySettle) {
    clearTimeout(pendingOverlaySettle);
  }

  pendingOverlaySettle = setTimeout(() => {
    pendingOverlaySettle = null;

    if (!overlayWindow || overlayWindow.isDestroyed()) {
      return;
    }

    ensureOverlayWindowPosition();
    saveBounds("overlayBounds", overlayWindow);
  }, OVERLAY_SETTLE_DELAY_MS);
}

function recenterOverlayWindow() {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }

  const currentBounds = overlayWindow.getBounds();

  setOverlayBounds(
    getCenteredOverlayBounds(
      {
        width: currentBounds.width,
        height: currentBounds.height,
      },
      currentOverlayMinimum(),
    ),
  );
}

function ensureOverlayWindowPosition() {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }

  setOverlayBounds(overlayWindow.getBounds());
}

/** Collapsed, the minibar is the size to keep; only its position is clamped. */
function currentOverlayMinimum(): OverlaySizeHint {
  if (overlayExpandedBounds && overlayWindow && !overlayWindow.isDestroyed()) {
    const { width, height } = overlayWindow.getBounds();
    return { width, height };
  }

  return OVERLAY_MIN_SIZE;
}

/**
 * Collapse the overlay window to `size` (the minibar), or restore it with null.
 * Idempotent both ways: collapsing again only resizes, expanding while expanded
 * does nothing. The panel reopens where the minibar was dragged to, clamped so the
 * whole panel stays on screen.
 */
function setOverlayMinimized(size: { width: number; height: number } | null) {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }

  const current = overlayWindow.getBounds();

  if (size === null) {
    if (!overlayExpandedBounds) return;

    const restored = normalizeOverlayBounds({ ...overlayExpandedBounds, x: current.x, y: current.y });
    overlayExpandedBounds = null;
    overlayWindow.setResizable(true);
    overlayWindow.setBounds(restored);
    overlayWindow.setMinimumSize(OVERLAY_MIN_SIZE.width, OVERLAY_MIN_SIZE.height);
    return;
  }

  if (!overlayExpandedBounds) {
    overlayExpandedBounds = normalizeOverlayBounds(current);
  }

  overlayWindow.setMinimumSize(size.width, size.height);
  overlayWindow.setResizable(false);
  overlayWindow.setBounds({ x: current.x, y: current.y, width: size.width, height: size.height });
}

function parseOverlaySize(size: unknown): { width: number; height: number } | null {
  if (size === null) return null;

  const { width, height } = (size ?? {}) as { width?: unknown; height?: unknown };
  const valid = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

  if (!valid(width) || !valid(height)) {
    throw new Error(`Invalid overlay size: ${JSON.stringify(size)}`);
  }

  return { width, height };
}

/**
 * Raise the overlay above the game. Only for a window already on screen: on Windows,
 * re-applying the topmost z-order and `moveTop` to the still-hidden overlay at
 * startup mapped its HWND without Chromium ever painting it, leaving an invisible
 * pane over the screen that swallowed every click until the hotkey hid it.
 */
function promoteOverlayWindow() {
  if (!overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) {
    return;
  }

  overlayWindow.setIgnoreMouseEvents(false);

  if (process.platform === "win32") {
    overlayWindow.setAlwaysOnTop(true, "screen-saver", 1);
    overlayWindow.setFullScreenable(false);
    overlayWindow.moveTop();
    return;
  }

  overlayWindow.setAlwaysOnTop(true, "floating");
}

function shutdownApplication() {
  if (isQuitting) {
    return;
  }

  isQuitting = true;
  globalShortcut.unregisterAll();

  // Main window bounds reach the cache synchronously, but the overlay's only do
  // so once the drag settles — a quit inside that window would drop them.
  if (pendingOverlaySettle && overlayWindow && !overlayWindow.isDestroyed()) {
    clearTimeout(pendingOverlaySettle);
    pendingOverlaySettle = null;
    saveBounds("overlayBounds", overlayWindow);
  }

  flushWindowState();

  if (appTray) {
    appTray.destroy();
    appTray = null;
  }

  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
  }

  app.quit();
}

function restoreMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.setSkipTaskbar(false);
  mainWindow.show();

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.focus();
}

function minimizeMainWindowToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  mainWindow.setSkipTaskbar(true);
  mainWindow.hide();
}

/** Labels are resolved at build time, so this is re-run whenever the locale changes. */
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: t("electron.trayOpen"),
      click: () => {
        restoreMainWindow();
      },
    },
    {
      label: t("electron.trayShowOverlay"),
      click: () => {
        if (!overlayWindow || overlayWindow.isDestroyed()) {
          return;
        }

        showOverlayWindow();
      },
    },
    { type: "separator" },
    {
      label: t("electron.trayQuit"),
      click: () => {
        shutdownApplication();
      },
    },
  ]);
}

function createTray() {
  if (appTray) {
    return;
  }

  appTray = new Tray(nativeImage.createFromPath(trayIconPath()));
  appTray.setToolTip("Exile Build PoE");
  appTray.setContextMenu(buildTrayMenu());

  appTray.on("click", () => {
    restoreMainWindow();
  });
}

function rebuildTrayMenu() {
  appTray?.setContextMenu(buildTrayMenu());
}

function createMainWindow() {
  const persisted = readWindowState();

  mainWindow = new BrowserWindow({
    width: persisted.mainBounds?.width ?? 1460,
    height: persisted.mainBounds?.height ?? 920,
    x: persisted.mainBounds?.x,
    y: persisted.mainBounds?.y,
    minWidth: 1180,
    minHeight: 780,
    backgroundColor: "#14110f",
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  attachExternalLinkHandlers(mainWindow);
  loadRendererWindow(mainWindow);

  mainWindow.on("close", (event) => {
    if (mainWindow) {
      saveBounds("mainBounds", mainWindow);
    }

    if (isQuitting || process.platform === "darwin" || !mainWindow) {
      return;
    }

    event.preventDefault();

    const action = dialog.showMessageBoxSync(mainWindow, {
      type: "question",
      buttons: [t("electron.dialogClose"), t("electron.dialogMinimize"), t("electron.dialogCancel")],
      defaultId: 1,
      cancelId: 2,
      noLink: true,
      title: t("electron.dialogTitle"),
      message: t("electron.dialogMessage"),
      detail: t("electron.dialogDetail"),
    });

    if (action === 0) {
      shutdownApplication();
      return;
    }

    if (action === 1) {
      minimizeMainWindowToTray();
    }
  });

  mainWindow.on("minimize", () => {
    if (process.platform !== "win32" || isQuitting) {
      return;
    }

    minimizeMainWindowToTray();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;

    if (process.platform !== "darwin") {
      shutdownApplication();
    }
  });

  mainWindow.on("move", () => {
    if (mainWindow) {
      saveBounds("mainBounds", mainWindow);
    }
  });

  mainWindow.on("resize", () => {
    if (mainWindow) {
      saveBounds("mainBounds", mainWindow);
    }
  });
}

function createOverlayWindow() {
  const persisted = readWindowState();
  const initialBounds = getInitialOverlayBounds(persisted);

  overlayWindow = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    x: initialBounds.x,
    y: initialBounds.y,
    show: false,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    fullscreenable: false,
    backgroundColor: "#00000000",
    title: "Exile Build PoE Overlay",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  overlayWindow.setMinimumSize(OVERLAY_MIN_SIZE.width, OVERLAY_MIN_SIZE.height);

  attachExternalLinkHandlers(overlayWindow);
  loadRendererWindow(overlayWindow, "/overlay");
  overlayRequestedVisible = false;

  // Safety net for the startup bug above: if anything maps the overlay before the
  // user asked for it, take it back down instead of leaving a click-eating pane.
  overlayWindow.once("ready-to-show", hideUnrequestedOverlay);
  setTimeout(hideUnrequestedOverlay, 2000);

  overlayWindow.on("show", () => {
    promoteOverlayWindow();
    setTimeout(promoteOverlayWindow, 120);
  });

  overlayWindow.on("close", () => {
    if (overlayWindow) {
      saveBounds("overlayBounds", overlayWindow);
    }
  });

  overlayWindow.on("closed", () => {
    overlayWindow = null;
    overlayExpandedBounds = null;
  });

  overlayWindow.on("move", scheduleOverlaySettle);
  overlayWindow.on("resize", scheduleOverlaySettle);
}

function emitShortcut(shortcut: ShortcutName) {
  for (const target of [mainWindow, overlayWindow]) {
    if (target && !target.isDestroyed()) {
      target.webContents.send("shortcut", shortcut);
    }
  }
}

function toggleOverlayVisibility() {
  if (!overlayWindow) {
    return;
  }

  if (overlayWindow.isVisible()) {
    overlayRequestedVisible = false;
    overlayWindow.hide();
    return;
  }

  showOverlayWindow();
}

function showOverlayWindow() {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }

  overlayRequestedVisible = true;
  ensureOverlayWindowPosition();
  overlayWindow.showInactive();
  promoteOverlayWindow();
}

function hideUnrequestedOverlay() {
  if (!overlayWindow || overlayWindow.isDestroyed() || overlayRequestedVisible) {
    return;
  }

  if (overlayWindow.isVisible()) {
    console.warn("[overlay] Hiding an overlay window that was shown without a request");
    overlayWindow.hide();
  }
}

/* ── Auto-updater ── */

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", (info) => {
    const version = info.version;
    for (const win of [mainWindow, overlayWindow]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send("updater:update-available", version);
      }
    }
  });

  autoUpdater.on("download-progress", (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("updater:download-progress", Math.round(progress.percent));
    }
  });

  autoUpdater.on("update-downloaded", () => {
    for (const win of [mainWindow, overlayWindow]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send("updater:update-downloaded");
      }
    }
  });

  autoUpdater.on("update-not-available", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("updater:up-to-date");
    }
  });

  autoUpdater.on("error", (err) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("updater:error", err.message);
    }
  });

  // Check for updates after a short delay so the window is ready
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 5_000);
}

/**
 * Reports which actions could not be bound, so the UI can say so instead of
 * pretending the rebind worked. globalShortcut.register() signals "another app
 * already owns this accelerator" by returning false, not by throwing, so the
 * return value has to be checked as well as the throw caught.
 */
function registerShortcuts(): HotkeyState {
  globalShortcut.unregisterAll();
  const config = readHotkeys();
  const failed: HotkeyAction[] = [];

  for (const [action, accelerator] of Object.entries(config) as Array<[HotkeyAction, string]>) {
    if (!accelerator) continue;

    let registered = false;

    try {
      registered = globalShortcut.register(accelerator, () => {
        if (action === "toggle-overlay") {
          toggleOverlayVisibility();
          return;
        }
        emitShortcut(action);
      });
    } catch (err) {
      console.warn(`[Hotkeys] Invalid accelerator for ${action} → ${accelerator}:`, err);
    }

    if (!registered) {
      console.warn(`[Hotkeys] Could not bind ${action} → ${accelerator}`);
      failed.push(action);
    }
  }

  hotkeyState = { config, failed };
  return hotkeyState;
}

/**
 * One copy of the app at a time. Launching it again from a shortcut while it sat in
 * the tray used to start a second copy with its own overlay window, whose hotkey
 * could not register — leaving an overlay the hotkey did not control. A second
 * launch now just brings the running copy's window back.
 */
const hasInstanceLock = app.requestSingleInstanceLock();

if (!hasInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    restoreMainWindow();
  });
}

app.whenReady().then(() => {
  if (!hasInstanceLock) {
    return;
  }

  loadLocale();
  createMainWindow();
  createOverlayWindow();
  createTray();
  registerShortcuts();
  ensurePoeAssetsState();
  void queueAutomaticPoeAssetSync();
  setupAutoUpdater();

  screen.on("display-added", ensureOverlayWindowPosition);
  screen.on("display-removed", ensureOverlayWindowPosition);
  screen.on("display-metrics-changed", ensureOverlayWindowPosition);

  ipcMain.handle("app:toggle-overlay", async () => {
    toggleOverlayVisibility();
  });

  ipcMain.handle("overlay:reset-position", async () => {
    recenterOverlayWindow();
  });

  ipcMain.handle("overlay:set-minimized", async (_event, size: unknown) => {
    setOverlayMinimized(parseOverlaySize(size));
  });

  ipcMain.handle("pob:resolve-source", async (_event, sourceType: ImportSourceType, sourceValue: string) => {
    return resolvePobSource(sourceType, sourceValue);
  });

  ipcMain.handle("app:set-locale", async (_event, locale: string) => {
    if (!isSupportedLocale(locale)) {
      console.warn(`[i18n] Ignoring unsupported locale from renderer: ${locale}`);
      return;
    }

    saveLocale(locale);
    rebuildTrayMenu();
  });

  ipcMain.handle("hotkeys:get", async () => {
    return hotkeyState;
  });

  ipcMain.handle("hotkeys:set", async (_event, action: HotkeyAction, accelerator: string) => {
    saveHotkeys({ ...readHotkeys(), [action]: accelerator });
    return registerShortcuts();
  });

  ipcMain.handle("hotkeys:reset", async () => {
    saveHotkeys({ ...DEFAULT_HOTKEYS });
    return registerShortcuts();
  });

  ipcMain.handle("updater:check", async () => {
    return autoUpdater.checkForUpdates().catch(() => null);
  });

  ipcMain.handle("updater:download", async () => {
    return autoUpdater.downloadUpdate().catch(() => null);
  });

  ipcMain.handle("updater:install", async () => {
    autoUpdater.quitAndInstall(false, true);
  });

  ipcMain.handle("updater:get-version", async () => {
    return app.getVersion();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
      createOverlayWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    shutdownApplication();
  }
});

app.on("before-quit", () => {
  isQuitting = true;
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  flushWindowState();
});
