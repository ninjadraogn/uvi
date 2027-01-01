import { ipcMain, BrowserWindow } from 'electron';
import { join } from 'path';
import { is } from '@electron-toolkit/utils';
import { createThemedWindow } from './theme';
import { getMainWindow } from '../window';
import { setChatWindowThrottlingHold } from '../background-throttling';
import { hardenWebContents, SECURE_WEB_PREFERENCES } from '../security/electron-hardening';

// ============================================
// CHAT WINDOW — отдельное окно текстового чата
// ============================================
// Кнопка в хэдере приложения (и пункт трея «Open Chat») открывает отдельное
// обычное окно с текстовым чатом — репрезентацию ChatPage. Окно — отдельный
// renderer-процесс: грузит тот же index.html с маркером ?mode=chat (renderer
// ветвится на минимальный ChatWindowPage со своим MantineProvider).
//
// Окно Home управляет сессией и AgentClient. Через chatWindow:state оно
// передаёт изменения чата (см. lib/chat-window-link.ts). Главный процесс
// обновляет полный снимок и пересылает изменения окну чата. При загрузке
// окно запрашивает chatWindow:getState, чтобы получить и ранние изменения.
// Команды chatWindow:command идут обратно в Home и выполняются через его
// хранилища. Главный процесс не проверяет содержимое снимков и команд.

const DEFAULT_WIDTH = 420;
const DEFAULT_HEIGHT = 700;
const MIN_WIDTH = 350;
const MIN_HEIGHT = 540; // как минимальная высота главного окна

// Единственное окно чата + кэш последнего ПОЛНОГО кадра состояния (мерж патчей).
let chatWindow: BrowserWindow | null = null;
let currentState: Record<string, unknown> | null = null;

// Сообщить окну Home об открытии/закрытии окна чата — по этому событию оно
// запускает/останавливает насос кадров (chat-window-link).
function notifyHomeOpenChanged(open: boolean): void {
  getMainWindow()?.webContents.send('chatWindow:openChanged', open);
}

function createChatWindow(): BrowserWindow {
  const win = createThemedWindow(28, {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    resizable: true,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      ...SECURE_WEB_PREFERENCES,
      preload: join(__dirname, '../preload/index.js'),
    },
  });

  win.on('ready-to-show', () => win.show());

  hardenWebContents(win, { allowExternalLinks: true });

  const search = 'mode=chat';
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?${search}`);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), { search });
  }

  return win;
}

/**
 * Открыть окно чата (или сфокусировать уже открытое). Зовётся из renderer
 * (кнопка в хэдере, chatWindow:open) и из трея (пункт «Open Chat») — трей живёт
 * в main, поэтому ему renderer-маршрут не нужен.
 */
export function openChatWindow(): void {
  if (chatWindow && !chatWindow.isDestroyed()) {
    if (chatWindow.isMinimized()) chatWindow.restore();
    chatWindow.show();
    chatWindow.focus();
    return;
  }

  currentState = null; // кадры прошлого окна устарели; Home пушнёт свежий полный
  chatWindow = createChatWindow();

  // Пока окно чата открыто, Home может быть спрятан в трей — но именно он гонит
  // кадры состояния и исполняет команды. Снимаем с него троттлинг фона через
  // общий модуль держателей (третье независимое условие).
  setChatWindowThrottlingHold(true);
  notifyHomeOpenChanged(true);

  chatWindow.on('closed', () => {
    chatWindow = null;
    currentState = null;
    setChatWindowThrottlingHold(false);
    notifyHomeOpenChanged(false);
  });
}

/**
 * Закрыть окно чата, если открыто (смена профиля: окно — зеркало сессии
 * прежнего профиля). Состояние подчищает обработчик 'closed'.
 */
export function closeChatWindow(): void {
  if (chatWindow && !chatWindow.isDestroyed()) chatWindow.close();
}

export function registerChatWindowHandlers(): void {
  // Открытие из окна Home (кнопка в хэдере).
  ipcMain.handle('chatWindow:open', () => {
    openChatWindow();
  });

  // «Открыто ли окно чата сейчас» — для рестарта насоса кадров при перезагрузке
  // renderer'а Home (dev/HMR): событие openChanged к тому моменту уже прозвучало.
  ipcMain.handle('chatWindow:isOpen', () => !!(chatWindow && !chatWindow.isDestroyed()));

  // Патч состояния от Home: мерж в кэш полного кадра + ретрансляция окну чата.
  // Fire-and-forget (паттерн companion:audioFrame).
  ipcMain.on('chatWindow:state', (_event, patch: unknown) => {
    if (!patch || typeof patch !== 'object') return;
    currentState = { ...(currentState ?? {}), ...(patch as Record<string, unknown>) };
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.webContents.send('chatWindow:state', patch);
    }
  });

  // Окно чата при загрузке запрашивает полный кадр (стартовые патчи Home уходят
  // раньше, чем окно готово их принять, — паттерн companion:getSubtitle).
  ipcMain.handle('chatWindow:getState', (): unknown => currentState);

  // Команда окна чата → окно Home (там штатные экшены сторов).
  ipcMain.on('chatWindow:command', (_event, command: unknown) => {
    getMainWindow()?.webContents.send('chatWindow:command', command);
  });
}
