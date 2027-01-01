import {
  app,
  ipcMain,
  BrowserWindow,
  Menu,
  screen,
  globalShortcut,
  type WebContents,
} from 'electron';
import { join } from 'path';
import { is } from '@electron-toolkit/utils';
import {
  store,
  DEFAULT_COMPANION_HOTKEY,
  DEFAULT_COMPANION_CLICK_THROUGH,
  DEFAULT_COMPANION_RESIZABLE,
  DEFAULT_COMPANION_SHOW_CORNERS,
  COMPANION_SCALE_MIN,
  COMPANION_SCALE_MAX,
} from '../store';
import { setCompanionThrottlingHold } from '../background-throttling';
import {
  CompanionCursorControl,
  isWaylandSession,
  supportsCursorTracking,
} from '../companion-cursor';
import { bindX11Region } from '../x11-region';
import { CompanionDrag, type InteractionReceiver } from '../companion-drag';
import { needsCompanionDock, startDockResize } from '../companion-dock';
import {
  bindWindowsCompanionPosition,
  type WindowsCompanionPosition,
  windowsCompanionSize,
} from '../companion-position';
import { bindWindowSeat, seatWindowId } from '../seat/bind';
import { getMainWindow } from '../window';
import { hardenWebContents, SECURE_WEB_PREFERENCES } from '../security/electron-hardening';
import type { CompanionFrameSize } from '../../preload/api/companion';
import { buildTrayMenuTemplate, refreshTrayMenu, setTrayClickThroughControl } from '../tray';
import type { SpeechPosition } from '../../preload/speech-audio';
import type { AvatarAnimationSettings } from './settings';

// ============================================
// COMPANION MODE — отдельное окно-компаньон
// ============================================
// «Run Companion» с любой страницы открывает ?mode=companion с полным кадром Home.
// Начальный размер и пределы ресайза считаем от этого кадра. Камера в новом окне
// использует пропорции своего контейнера и сохранённое положение модели.
//
// Аудио (липсинк/реакции) живёт в окне Home: оттуда покадрово прокидывается через
// main сюда (companion:audioFrame), компаньон отдаёт его своему движку.

function isValidFrameSize(value: unknown): value is CompanionFrameSize {
  if (!value || typeof value !== 'object') return false;
  const { width, height } = value as Partial<CompanionFrameSize>;
  return (
    typeof width === 'number' &&
    Number.isSafeInteger(width) &&
    width >= 2 &&
    typeof height === 'number' &&
    Number.isSafeInteger(height) &&
    height >= 2
  );
}

// Единственное окно-компаньон + его «хост» (webContents окна Home, инициировавшего
// запуск): хост получает уведомление о закрытии и отдаёт компаньону аудио.
let companionWindow: BrowserWindow | null = null;
let hostWebContents: WebContents | null = null;
let modelReady: boolean | null = null;
let cursorControl: CompanionCursorControl | undefined;
let drag: CompanionDrag | undefined;
let receiver: (InteractionReceiver & { cancel(): void }) | undefined;

export function bindInteractionReceiver(value: InteractionReceiver & { cancel(): void }): void {
  receiver = value;
}

export function silenceCompanionGesture(): void {
  drag?.silence();
}
let currentFrame: {
  home: CompanionFrameSize;
  position?: WindowsCompanionPosition;
  dock: boolean;
} | null = null;

export function getCompanionContents(): WebContents | null {
  return companionWindow && !companionWindow.isDestroyed() ? companionWindow.webContents : null;
}

// В новое окно приходит актуальная метка после готовности его VRM.
export function sendSpeechPosition(position: SpeechPosition | null): void {
  const win = companionWindow;
  if (modelReady && win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) {
    win.webContents.send('agent:speechPosition', position);
  }
}

/** Окно при создании читает свой снимок. Сюда попадают последующие изменения. */
export function notifyAnimationSettings(settings: AvatarAnimationSettings): void {
  if (companionWindow && !companionWindow.isDestroyed()) {
    companionWindow.webContents.send('settings:avatarAnimationChanged', settings);
  }
}

// Снять лоадер можно и при ошибке. Получателем движения может быть только
// успешно загруженная модель в видимом окне, в том числе без фокуса.
function reportModelState(win: BrowserWindow): void {
  if (win !== companionWindow || win.isDestroyed() || modelReady === null) return;
  const visible = win.isVisible() && !win.isMinimized();
  if (!modelReady || !visible) drag?.finish();
  cursorControl?.setReady(modelReady && visible);
  if (!hostWebContents || hostWebContents.isDestroyed()) return;
  hostWebContents.send('companion:ready', modelReady ? (visible ? 'ready' : 'paused') : 'error');
}

// Первый кадр субтитров может прийти до загрузки компаньона.
// Окно заберёт его через companion:getSubtitle.
let currentSubtitle: unknown = null;

// Зарегистрированный глобальный хоткей (one-shot разговор) — живёт только пока
// открыто окно-компаньон. На срабатывание шлёт 'companion:hotkey' окну Home,
// которое запускает захват одной реплики (System2.captureOnce).
let registeredHotkey: string | null = null;

function getHotkey(): string {
  return store.get('companionHotkey') || DEFAULT_COMPANION_HOTKEY;
}

function getClickThrough(): boolean {
  return store.get('companionClickThrough') ?? DEFAULT_COMPANION_CLICK_THROUGH;
}

function getResizable(): boolean {
  return store.get('companionResizable') ?? DEFAULT_COMPANION_RESIZABLE;
}

function getShowCorners(): boolean {
  return store.get('companionShowCorners') ?? DEFAULT_COMPANION_SHOW_CORNERS;
}

// Поверх полноэкранных приложений: на macOS окно-панель, на Windows
// уровень screen-saver (см. createCompanionWindow). Рубильник уровня сборки, а не
// пользовательская настройка: false возвращает прежнее поведение (floating, на macOS
// окно живёт на одном рабочем столе). На Linux не действует — там порядок слоёв
// решает оконный менеджер: спецификация EWMH ставит полноэкранное окно в фокусе выше
// окон «поверх», а под Wayland always-on-top не поддерживается вовсе.
const OVER_FULL_SCREEN_ENABLED = true;

function clampScale(value: number): number {
  return Math.min(COMPANION_SCALE_MAX, Math.max(COMPANION_SCALE_MIN, value));
}

/** Запомненный масштаб окна относительно кадра с Home (битое значение в store → 1). */
function getScale(): number {
  const scale = store.get('companionScale');
  return typeof scale === 'number' && Number.isFinite(scale) ? clampScale(scale) : 1;
}

/**
 * Настройки окна-компаньона для поверхностей: модалка Companion Settings (окно
 * Home), контекстное меню компаньона, трей (сквозные клики) и уголки в самом окне.
 * Зеркало — CompanionWindowOptions в preload/api/companion.ts.
 */
export interface CompanionWindowOptions {
  clickThrough: boolean;
  resizable: boolean;
  showCorners: boolean;
  interactionReplies: boolean;
  scale: number;
}

function getWindowOptions(): CompanionWindowOptions {
  return {
    clickThrough: getClickThrough(),
    resizable: getResizable(),
    showCorners: getShowCorners(),
    interactionReplies: store.get('companionInteractionReplies') !== false,
    scale: getScale(),
  };
}

// Любое изменение рассылается всем окнам (паттерн settings:uiLanguageChanged):
// модалка живёт в окне Home, уголки — в компаньоне, а менять настройки могут и
// модалка, и контекстное меню, и трей (сквозные клики), и ручной ресайз. Каждый
// слушает один канал, не зная про остальных.
function broadcastWindowOptions(): void {
  const options = getWindowOptions();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('companion:windowOptionsChanged', options);
  }
}

// Сквозные клики (три поверхности — модалка, меню компаньона, трей):
// окно сразу начинает или перестаёт пропускать мышь, трей перестраивается под
// новую галочку (меню компаньона собирается на каждый показ само).
function setClickThrough(value: boolean): void {
  if (value) drag?.finish();
  store.set('companionClickThrough', value);
  cursorControl?.setClickThrough(value);
  broadcastWindowOptions();
  refreshTrayMenu();
}

function setResizable(value: boolean): void {
  drag?.finish();
  store.set('companionResizable', value);
  if (companionWindow && !companionWindow.isDestroyed() && !currentFrame?.dock) {
    companionWindow.setResizable(value);
  }
  cursorControl?.setResizable(value);
  broadcastWindowOptions();
}

function setShowCorners(value: boolean): void {
  store.set('companionShowCorners', value);
  broadcastWindowOptions();
}

// Полный кадр Home допустим всегда. Увеличение ограничено рабочей областью.
function maxScaleFor(frame: CompanionFrameSize, area: Electron.Rectangle): number {
  return Math.max(
    1,
    Math.min(COMPANION_SCALE_MAX, area.width / frame.width, area.height / frame.height),
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Сброс размера к 1:1: окно снова размером кадра с Home. Якорь — низ окна и центр
 * по горизонтали, чтобы аватар остался стоять там же и поменялся только размер (у
 * программного setBounds на месте остался бы левый верхний угол). Окно при этом не
 * выпускаем за рабочую область. Компаньон не запущен — только пишем масштаб, он
 * применится при следующем старте.
 */
function resetScale(): void {
  drag?.finish();
  store.set('companionScale', 1);
  if (companionWindow && !companionWindow.isDestroyed() && currentFrame) {
    const bounds = companionWindow.getBounds();
    const { home, position } = currentFrame;
    const { workArea: area, scaleFactor } = screen.getDisplayMatching(bounds);
    const { width, height } = position ? windowsCompanionSize(home, scaleFactor) : home;
    position?.rememberSize(home);
    const x = Math.round(bounds.x + (bounds.width - width) / 2);
    const y = bounds.y + bounds.height - height;
    companionWindow.setBounds({
      x: clamp(x, area.x, area.x + area.width - width),
      y: clamp(y, area.y, area.y + area.height - height),
      width,
      height,
    });
  }
  broadcastWindowOptions();
}

function unregisterHotkey(): void {
  if (!registeredHotkey) return;
  try {
    globalShortcut.unregister(registeredHotkey);
  } catch {
    /* ignore */
  }
  registeredHotkey = null;
}

// Регистрирует текущий хоткей; true — успех. Сначала снимает прежний.
function registerHotkey(): boolean {
  unregisterHotkey();
  const accel = getHotkey();
  try {
    const ok = globalShortcut.register(accel, () => {
      if (hostWebContents && !hostWebContents.isDestroyed()) {
        hostWebContents.send('companion:hotkey');
      }
    });
    if (ok) registeredHotkey = accel;
    else console.error('[Companion] globalShortcut.register returned false:', accel);
    return ok;
  } catch (err) {
    console.error('[Companion] Failed to register hotkey:', accel, err);
    return false;
  }
}

// Передаём величину выхода за рабочую область с каждой стороны без координат
// экрана. Окно компаньона само учитывает масштаб модели и размер субтитров.
function bindSubtitleInsets(win: BrowserWindow): void {
  const contents = win.webContents;
  let last = '';
  function update(): void {
    if (win.isDestroyed() || contents.isDestroyed()) return;
    const b = win.getContentBounds();
    const a = screen.getDisplayMatching(b).workArea;
    const insets = [
      Math.max(0, a.y - b.y),
      Math.max(0, b.x + b.width - a.x - a.width),
      Math.max(0, b.y + b.height - a.y - a.height),
      Math.max(0, a.x - b.x),
    ];
    const key = insets.join(',');
    if (last === key) return;
    last = key;
    contents.send('companion:subtitleInsets', insets);
  }
  function stop(): void {
    win.off('move', update);
    win.off('resize', update);
    screen.off('display-metrics-changed', update);
    last = '';
  }
  contents.ipc.on('companion:watchSubtitleInsets', (event, watch: unknown) => {
    if (win.isDestroyed() || event.senderFrame !== contents.mainFrame) return;
    stop();
    if (watch !== true) return;
    win.on('move', update);
    win.on('resize', update);
    screen.on('display-metrics-changed', update);
    update();
  });
  contents.on('did-start-loading', stop);
  contents.on('render-process-gone', stop);
  win.once('closed', stop);
}

function seatHelperPath(): string | undefined {
  // Вызов только при trackCursor. Нативный Wayland отсекается до чтения XID.
  if (process.platform === 'linux' && process.env.DISPLAY) {
    const arch = process.arch === 'arm' ? 'armv7l' : process.arch;
    return app.isPackaged
      ? join(process.resourcesPath, 'uvi-window-list')
      : join(app.getAppPath(), 'out', 'seat', `uvi-window-list-linux-${arch}`);
  }
  if (process.platform === 'win32') {
    return app.isPackaged
      ? join(process.resourcesPath, 'uvi-window-list.exe')
      : join(app.getAppPath(), 'out', 'seat', `uvi-window-list-${process.arch}.exe`);
  }
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    return app.isPackaged
      ? join(process.resourcesPath, '..', 'Helpers', 'uvi-window-list')
      : join(app.getAppPath(), 'out', 'seat', `uvi-window-list-${arch}`);
  }
  return undefined;
}

function createCompanionWindow(frame: CompanionFrameSize): BrowserWindow {
  const ozone = app.commandLine.getSwitchValue('ozone-platform');
  const trackCursor = supportsCursorTracking(process.platform, ozone, process.env);
  // ShapeInput нужен на обоих X-серверах. Панель нужна в GNOME и KDE с XWayland.
  const x11 = process.platform === 'linux' && trackCursor;
  const xwayland = x11 && isWaylandSession(process.env);
  const dock = needsCompanionDock(xwayland, process.env);
  const primary = screen.getPrimaryDisplay();
  const { x: ax, y: ay, width: aw, height: ah } = primary.workArea;

  // Ресайз мышью включается в настройках. Поддержка изменения размера
  // прозрачного окна зависит от платформы. Сохраняем коэффициент относительно
  // кадра Home, ограничиваем размер рабочей областью и сохраняем пропорции.
  const maxScale = maxScaleFor(frame, primary.workArea);
  const scale = Math.min(getScale(), maxScale);
  const frameAt = (factor: number): CompanionFrameSize => ({
    width: Math.round(frame.width * factor),
    height: Math.round(frame.height * factor),
  });
  const onPrimary = (size: CompanionFrameSize): CompanionFrameSize =>
    process.platform === 'win32' ? windowsCompanionSize(size, primary.scaleFactor) : size;
  const size = frameAt(scale);
  const { width, height } = onPrimary(size);
  const minimum = onPrimary(frameAt(COMPANION_SCALE_MIN));
  const maximum = onPrimary(frameAt(maxScale));

  // Правый нижний угол рабочей области (workArea уже исключает меню-бар и док), с
  // небольшим отступом от краёв. Дальше окно двигает сам пользователь.
  const MARGIN = 16;
  const x = Math.round(ax + aw - width - MARGIN);
  const y = Math.round(ay + ah - height - MARGIN);

  // ⚠️ Windows (Electron 39): окно создаём ВСЕГДА
  // ресайзабельным, а выключенный ресайз применяем сразу после создания (ниже).
  // Если создать прозрачное окно нересайзабельным и включить ресайз на лету, ломаются
  // две вещи. Курсор: Chromium выбирает его по флагу «можно ресайзить» у окна, а Electron
  // для прозрачных окон на Windows не обновляет флаг после создания — у края висит
  // «запрещено» (IDC_NO), хотя ресайз работает. Пределы: при включении Electron
  // восстанавливает их из копии, сохранённой при выключении, а у окна, созданного
  // нересайзабельным, копия пустая — min/max пропадают. Созданное ресайзабельным окно
  // получает верный флаг сразу, а setResizable(false) сохраняет наши пределы и при
  // включении вернёт их. Прозрачности это не вредит: системную рамку Chromium
  // полупрозрачным окнам не добавляет. macOS и Linux этим не страдают — там как было.
  const resizableAtCreate = process.platform === 'win32' || (!dock && getResizable());

  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    useContentSize: true,
    frame: false,
    // macOS иначе упирает верхнюю прозрачную часть окна в строку меню.
    // Пределы ресайза по размеру рабочей области остаются ниже.
    ...(process.platform === 'darwin'
      ? { enableLargerThanScreen: true, acceptFirstMouse: true }
      : {}),
    transparent: true,
    // macOS: окно без системного заголовка. Electron и при frame:false
    // создаёт NSWindow с заголовком (NSWindowStyleMaskTitled), лишь делая его
    // прозрачным и пряча кнопки. Когда окно захватывают через ScreenCaptureKit
    // (OBS «Захват окна»), macOS ставит в этот невидимый заголовок плашку
    // демонстрации экрана, и она попадает в саму картинку стрима. С
    // roundedCorners:false Electron снимает заголовок совсем (SetBorderless),
    // плашке некуда встать. Побочно окно перестаёт быть fullscreenable, но у
    // компаньона это и так выключено. На других платформах опция не нужна.
    ...(process.platform === 'darwin' ? { roundedCorners: false } : {}),
    // macOS, поверх полноэкранных: видео на весь экран macOS уводит в отдельное
    // пространство (Space), а окно always-on-top остаётся в своём. Тип 'panel'
    // Electron'а добавляет окну флаги «во всех пространствах» и «в чужом
    // полноэкранном», плюс стиль неактивирующей панели (как у Spotlight): клик по
    // аватару не активирует Uvi, и macOS не выбрасывает из полноэкранного плеера в
    // пространство главного окна. Побочно компаньон виден на всех рабочих столах.
    // Обычное окно с setVisibleOnAllWorkspaces({ visibleOnFullScreen }) не взяли:
    // Electron для этого прячет иконку в доке и не возвращает её. С
    // roundedCorners:false выше не конфликтует — тот меняет только флаги заголовка,
    // а флаг панели Electron добавляет к стилю окна всегда (отсюда безвредная строка
    // AppKit «NSWindow does not support nonactivating panel styleMask 0x80» в stderr).
    ...(process.platform === 'darwin' && OVER_FULL_SCREEN_ENABLED ? { type: 'panel' } : {}),
    // В GNOME и KDE панель можно перемещать за границы рабочей области.
    // Полосу для ресайза обрабатываем сами через тот же захват указателя.
    ...(dock ? { type: 'dock' } : {}),
    resizable: resizableAtCreate,
    minWidth: minimum.width,
    minHeight: minimum.height,
    maxWidth: maximum.width,
    maxHeight: maximum.height,
    // Страховка: всё окно — drag-зона, и ОС может счесть двойной клик по ней двойным
    // кликом по заголовку. Пока окно не ресайзилось, развернуть его было нельзя;
    // с ресайзом разворачивание компаньона на весь экран не нужно тем более.
    maximizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      ...SECURE_WEB_PREFERENCES,
      preload: join(__dirname, '../preload/index.js'),
      // Компаньон «живёт» на рабочем столе и должен анимироваться, даже когда
      // фокус в другом приложении — иначе Chromium троттлит rAF/таймеры неактивного
      // окна и аватар начинает фризить. (Троттлинг самого движка по фокусу тоже
      // отключён через config.render.idleWhenUnfocused в CompanionPage.)
      backgroundThrottling: false,
    },
  });

  hardenWebContents(win, { allowExternalLinks: false });

  // Windows: окно создано ресайзабельным (см. resizableAtCreate выше) — выключенную
  // настройку применяем до показа окна.
  if (resizableAtCreate && !getResizable()) win.setResizable(false);

  // Держим поверх обычных окон (floating — предсказуемо: выше прочих окон, но не
  // перекрывает системные слои).
  // Windows, поверх полноэкранных: на уровнях floating…status Electron ставит окно
  // в z-порядке сразу ПОД панелью задач (MoveBehindTaskBarIfNeeded), а под
  // полноэкранным окном Windows опускает панель задач — и компаньона вместе с ней.
  // С 'screen-saver' привязки к панели нет, окно — обычное topmost выше неё (побочно
  // его можно затащить и поверх самой панели задач). На macOS уровень не трогаем —
  // там работает тип окна 'panel' выше.
  win.setAlwaysOnTop(
    true,
    process.platform === 'win32' && OVER_FULL_SCREEN_ENABLED ? 'screen-saver' : 'floating',
  );

  win.setAspectRatio(frame.width / frame.height);

  // Запоминаем масштаб по окончании ручного ресайза: на macOS/Windows — событие
  // 'resized' (один раз, когда пользователь отпустил край), на Linux его нет —
  // 'resize' с дебаунсом. Пропорции закреплены, поэтому хватает ширины; округление
  // до сотых — чтобы от запуска к запуску не копилась погрешность пикселей.
  const saveScale = (): void => {
    if (win.isDestroyed()) return;
    const [contentWidth] = win.getContentSize();
    const next = clampScale(Math.round((contentWidth / frame.width) * 100) / 100);
    if (next === getScale()) return;
    store.set('companionScale', next);
    broadcastWindowOptions();
  };
  const position =
    process.platform === 'win32'
      ? bindWindowsCompanionPosition(win, screen, size, saveScale)
      : undefined;
  currentFrame = { home: frame, position, dock };
  if (process.platform === 'linux') {
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    win.on('resize', () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(saveScale, 300);
    });
    win.on('closed', () => {
      if (saveTimer) clearTimeout(saveTimer);
    });
  } else if (!position) {
    win.on('resized', saveScale);
  }

  const helper = trackCursor ? seatHelperPath() : undefined;
  if (process.platform === 'linux') {
    const mode = xwayland ? 'XWayland' : trackCursor ? 'X11' : 'Wayland';
    console.info(
      `[Companion] Linux mode=${mode} ozone=${ozone || 'auto'} scale=${primary.scaleFactor} dock=${dock}`,
    );
  }
  if (trackCursor) bindSubtitleInsets(win);
  cursorControl = new CompanionCursorControl(
    win,
    trackCursor ? () => screen.getCursorScreenPoint() : null,
    getClickThrough(),
    getResizable(),
    x11 && helper
      ? (fallback) => bindX11Region(win, helper, seatWindowId(win), fallback)
      : undefined,
  );

  const page = win.webContents;
  const seat = helper
    ? bindWindowSeat(
        win,
        helper,
        screen,
        (id, edges) => {
          if (win === companionWindow && !page.isDestroyed())
            page.send('companion:input', { type: 'seat', id, edges });
        },
        getMainWindow(),
        { position },
      )
    : undefined;
  if (trackCursor) {
    const input = new CompanionDrag(
      position ?? win,
      cursorControl,
      () => screen.getCursorScreenPoint(),
      (command) => {
        if (!page.isDestroyed()) page.send('companion:input', command);
      },
      {
        available: () =>
          companionWindow === win &&
          !!modelReady &&
          !win.isDestroyed() &&
          win.isVisible() &&
          !win.isMinimized() &&
          !getClickThrough() &&
          store.get('companionInteractionReplies') !== false &&
          !!receiver?.available(),
        react: (target) => receiver?.react(target),
      },
      seat,
      dock
        ? (press) => {
            if (!getResizable() || getClickThrough()) return;
            const resize = startDockResize(
              win.getBounds(),
              press,
              frame,
              COMPANION_SCALE_MIN,
              maxScale,
            );
            return resize ? (point) => win.setBounds(resize(point)) : undefined;
          }
        : undefined,
    );
    drag = input;
    page.ipc.on('companion:input', (event, value: unknown) => {
      if (
        companionWindow !== win ||
        event.senderFrame !== page.mainFrame ||
        !modelReady ||
        !win.isVisible() ||
        win.isMinimized()
      )
        return;
      input.input(value);
    });
    win.on('move', () => input.moved());
    win.on('will-resize', () => input.finish());
    win.on('blur', () => input.finish());
    const disconnect = (): void => {
      input.finish();
      if (companionWindow === win) receiver?.cancel();
    };
    win.on('close', disconnect);
    page.on('did-start-loading', () => {
      if (companionWindow !== win) return;
      input.reload();
      receiver?.cancel();
      modelReady = null;
      cursorControl?.setReady(false);
    });
    page.on('render-process-gone', disconnect);
  }
  win.on('ready-to-show', () => win.show());

  // Контекстное меню по правому клику = меню трея + «Close companion» и
  // настройки окна (размер, уголки и сквозные клики). Меню собирается при каждом показе,
  // галочки актуальны.
  // Над аватаром в режиме no-drag ПКМ приходит в страницу и на Windows.
  // На рамке Windows перехватываем системное меню. На Linux (включая
  // системный перенос Wayland) preventDefault пропускает клик в страницу.
  const showContextMenu = (): void => {
    if (win.isDestroyed() || win !== companionWindow) return;
    drag?.finish();
    const options = getWindowOptions();
    const template = buildTrayMenuTemplate({
      onCloseCompanion: closeCompanion,
      onStandUp: seat?.seated ? () => seat.detach() : undefined,
      resizable: options.resizable,
      onToggleResizable: () => setResizable(!options.resizable),
      canResetSize: options.scale !== 1,
      onResetSize: resetScale,
      showCorners: options.showCorners,
      onToggleShowCorners: () => setShowCorners(!options.showCorners),
    });
    Menu.buildFromTemplate(template).popup({ window: win });
  };
  win.on('system-context-menu', (event) => {
    event.preventDefault();
    if (process.platform === 'win32') showContextMenu();
  });
  win.webContents.on('context-menu', showContextMenu);

  const search =
    'mode=companion' +
    (trackCursor ? '&pointer=1' : '') +
    (seat ? '&seat=1' : '') +
    (dock ? '&dock=1' : '');
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?${search}`);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), { search });
  }

  return win;
}

/** Закрыть окно-компаньон (если открыто) и почистить состояние. */
export function closeCompanion(): void {
  drag?.finish();
  drag = undefined;
  cursorControl?.setReady(false);
  cursorControl = undefined;
  currentFrame = null;
  if (companionWindow && !companionWindow.isDestroyed()) {
    companionWindow.close();
  }
  companionWindow = null;
}

export function registerCompanionHandlers(): void {
  // Размер полного кадра передаёт главное окно с текущей страницы.
  ipcMain.handle('companion:start', (event, size: unknown) => {
    if (!isValidFrameSize(size)) return false;
    closeCompanion();

    currentSubtitle = null;
    hostWebContents = event.sender;
    modelReady = null;
    const win = createCompanionWindow(size);
    companionWindow = win;
    const report = (): void => reportModelState(win);
    win.on('show', report);
    win.on('hide', report);
    win.on('minimize', report);
    win.on('restore', report);

    // Home воспроизводит речь и передаёт компаньону данные для анимации.
    // Отключаем замедление в фоне через общий модуль, чтобы закрытие
    // компаньона не отменяло запросы трея и отдельного окна чата.
    setCompanionThrottlingHold(true);

    // Глобальный хоткей живёт только пока открыт компаньон.
    registerHotkey();

    win.on('closed', () => {
      if (companionWindow && companionWindow !== win) return;
      drag = undefined;
      cursorControl = undefined;
      modelReady = null;
      companionWindow = null;
      currentFrame = null;
      unregisterHotkey();
      // Сообщаем окну Home, что компаньон закрыт (например, своей кнопкой), чтобы
      // оно вернуло кнопку и сняло заглушку/паузу рендера. И отпускаем держатель
      // троттлинга (вернётся, только если окно Home при этом не спрятано в трей).
      setCompanionThrottlingHold(false);
      if (hostWebContents && !hostWebContents.isDestroyed()) {
        hostWebContents.send('companion:closed');
      }
      hostWebContents = null;
    });

    return true;
  });

  // Остановка из окна Home.
  ipcMain.handle('companion:stop', () => {
    closeCompanion();
  });

  // Компаньон отрисовал аватар (или ошибка) — снимаем лоадер в окне Home.
  ipcMain.handle('companion:ready', (event, success: unknown) => {
    const win = companionWindow;
    if (!win || win.isDestroyed() || win.webContents !== event.sender) return;
    if (typeof success !== 'boolean') return;
    modelReady = success;
    reportModelState(win);
  });

  // Полные сквозные клики имеют приоритет над автоматикой. Вернуть управление
  // мышью можно в настройках или трее, даже когда окно не получает клики.
  ipcMain.handle('companion:setClickThrough', (_event, enabled: unknown): void => {
    setClickThrough(enabled === true);
  });
  setTrayClickThroughControl({
    isEnabled: getClickThrough,
    toggle: () => setClickThrough(!getClickThrough()),
  });

  // --- Ресайз, уголки и запомненный масштаб окна-компаньона ---
  // Персистятся и применяются реактивно, как click-through. Поверхностей две —
  // модалка Companion Settings (окно Home) и контекстное меню компаньона; их (и
  // уголки в самом окне) синхронизирует рассылка companion:windowOptionsChanged.
  ipcMain.handle('companion:getWindowOptions', (): CompanionWindowOptions => getWindowOptions());
  ipcMain.handle('companion:setInteractionReplies', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid interaction preference');
    if (!enabled) silenceCompanionGesture();
    store.set('companionInteractionReplies', enabled);
    broadcastWindowOptions();
  });

  ipcMain.handle('companion:setResizable', (_event, enabled: unknown): void => {
    setResizable(enabled === true);
  });

  ipcMain.handle('companion:setShowCorners', (_event, enabled: unknown): void => {
    setShowCorners(enabled === true);
  });

  ipcMain.handle('companion:resetScale', (): void => {
    resetScale();
  });

  // --- Глобальный хоткей one-shot разговора (настройка из модалки на Home) ---
  ipcMain.handle('companion:getHotkey', (): string => getHotkey());

  // Пока модалка записывает новую комбинацию — снять глобальный шорткат, иначе
  // текущая комбинация перехватывается ОС и не доходит до renderer'а (нельзя её
  // перезаписать). Resume вернёт регистрацию (только если компаньон ещё открыт).
  ipcMain.handle('companion:pauseHotkey', () => {
    unregisterHotkey();
  });

  ipcMain.handle('companion:resumeHotkey', () => {
    if (companionWindow && !companionWindow.isDestroyed()) registerHotkey();
  });

  // Сохранить новую комбинацию (явное «Сохранить» / UI «Save shortcut» в модалке). Перед сохранением
  // ПРОБУЕМ реально занять её глобально — это и есть проверка «свободна / занята
  // системой или другим приложением». Если занять нельзя (register → false), НЕ
  // сохраняем (была бы нерабочей) и возвращаем { ok:false } — модалка предупредит.
  ipcMain.handle('companion:setHotkey', (_event, accel: unknown): { ok: boolean } => {
    if (typeof accel !== 'string' || accel.trim().length === 0) return { ok: false };

    const companionActive = !!(companionWindow && !companionWindow.isDestroyed());

    // Снимаем нашу текущую регистрацию, чтобы тест не конфликтовал сам с собой.
    unregisterHotkey();

    let ok = false;
    try {
      ok = globalShortcut.register(accel, () => {
        if (hostWebContents && !hostWebContents.isDestroyed()) {
          hostWebContents.send('companion:hotkey');
        }
      });
    } catch (err) {
      console.error('[Companion] Probe registration failed:', accel, err);
      ok = false;
    }

    if (!ok) {
      // Комбинацию держит ОС/другое приложение — не сохраняем, возвращаем прежний
      // рабочий шорткат (если компаньон запущен).
      console.error(
        '[Companion] Shortcut unavailable (taken by the system or another app):',
        accel,
      );
      if (companionActive) registerHotkey();
      return { ok: false };
    }

    store.set('companionHotkey', accel);
    if (companionActive) {
      // Оставляем зарегистрированной — применилось сразу.
      registeredHotkey = accel;
    } else {
      // Компаньон не запущен — хоткей должен жить только во время режима; снимаем
      // тестовую регистрацию (зарегистрируется при следующем старте компаньона).
      globalShortcut.unregister(accel);
      registeredHotkey = null;
    }
    return { ok: true };
  });

  // Покадровый прокид аудио Home → компаньон (липсинк/реакции). Fire-and-forget.
  ipcMain.on('companion:audioFrame', (_event, frame: unknown) => {
    if (companionWindow && !companionWindow.isDestroyed()) {
      companionWindow.webContents.send('companion:audioFrame', frame);
    }
  });

  // Прокид субтитров Home → компаньон: текст (живой стрим или
  // последняя реплика) + стиль (размер/цвет) — настройки применяются к открытому
  // окну реактивно. Событийный (по изменению, см. companion-link.ts), не покадровый.
  ipcMain.on('companion:subtitle', (_event, frame: unknown) => {
    currentSubtitle = frame;
    if (companionWindow && !companionWindow.isDestroyed()) {
      companionWindow.webContents.send('companion:subtitle', frame);
    }
  });

  // Компаньон при загрузке запрашивает последний кадр субтитров (стартовые пуши
  // Home уходят раньше, чем окно готово их принять, — см. currentSubtitle).
  ipcMain.handle('companion:getSubtitle', (): unknown => currentSubtitle);
}
