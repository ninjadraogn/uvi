// До импортов, открывающих файлы рабочего профиля.
import { singleInstanceEnabled } from './single-instance';
import { app, BrowserWindow, globalShortcut, session, systemPreferences } from 'electron';
import { electronApp, optimizer } from '@electron-toolkit/utils';
import { initFileLogging } from './logging';
import { registerAllIpcHandlers } from './ipc';
import { createWindow, getMainWindow, markQuitting, showMainWindow } from './window';
import { initTray } from './tray';
import { initAppMenu } from './app-menu';
import { initAboutPanel } from './about';
import { initMigration } from './migration';
import { getThemePreference } from './ipc/theme';
import { ensureProfiles } from './profiles';
import { seedProfileDocs } from './context';
import { seedDefaultAvatars } from './avatars';
import { seedDefaultSkills } from './skills';
import { initScheduler } from './scheduler';
import { initMcp, closeMcp } from './mcp/manager';
import { initApiServer } from './api-server';
import { store, migrateStoreSecrets } from './store';
import { migrateConnectorSecrets } from './mcp/config';
import { migrateOAuthSecrets } from './mcp/oauth';
import { syncGlobalPttHotkey, unregisterGlobalPttHotkey } from './ptt-hotkey';
import { installCspHeaderGuard } from './security/electron-hardening';

// Файловое логирование — первым делом, до whenReady и остальной
// инициализации: перехват console.* + crash-хендлеры должны встать раньше любых
// логов. Дневные файлы — workspace/logs/, см. src/main/logging.ts.
initFileLogging();

// Повторный запуск с ярлыка или из меню приложений возвращает существующее
// окно Home. До первого показа его откроет штатный ready-to-show.
if (singleInstanceEnabled) {
  app.on('second-instance', () => {
    console.info('[app] Second launch requested');
    showMainWindow();
  });
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows (= appId из electron-builder.yml)
  electronApp.setAppUserModelId('ai.uviapp.desktop');

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  // Профили — до всего остального: настройки и документы персонажа живут
  // в папке активного профиля, а оркестратор читает их уже при регистрации IPC. Первый
  // запуск создаёт профиль по умолчанию (старую установку переносит в него).
  ensureProfiles();

  // One-time startup pass to re-encrypt any legacy plaintext secrets on disk via safeStorage.
  try {
    const migrated =
      migrateStoreSecrets() + migrateConnectorSecrets() + migrateOAuthSecrets();
    if (migrated > 0) {
      console.info(`[Security] Migrated ${migrated} legacy plaintext secret store(s) to safeStorage`);
    }
  } catch (e) {
    console.error('[Security] Secret migration failed (safeStorage unavailable?):', e);
  }

  registerAllIpcHandlers();

  // Засеять дефолтные AGENTS.md/USER.md/MEMORY.md активного профиля, если их ещё нет.
  // Fire-and-forget: окно не ждём — IPC character:* всё равно отдадут шаблон, даже
  // если seed ещё не дозаписался.
  void seedProfileDocs().catch((e) => console.error('[context] seedProfileDocs failed:', e));

  // Засеять дефолтные VRM-аватары в workspace/avatars при первом запуске
  // (seed-once, см. avatars/seedDefaultAvatars). Fire-and-forget: каталог
  // подтянется в renderer через IPC avatars:list, когда сид дозапишется.
  void seedDefaultAvatars().catch((e) => console.error('[avatars] seedDefaultAvatars failed:', e));

  // Копируем стартовые навыки один раз. Каталог подтянется
  // в renderer через IPC skills:list, когда сид дозапишется.
  void seedDefaultSkills().catch((e) => console.error('[skills] seedDefaultSkills failed:', e));

  // Планировщику нужен зарегистрированный обработчик доставки в ipc/agent.ts.
  // При запуске восстанавливаем таймеры и проверяем пропущенные задания.
  initScheduler();

  // Подключить MCP-серверы из workspace/mcp.json. После
  // registerAllIpcHandlers — домен `mcp:` уже зарегистрирован. Fire-and-forget:
  // коннект асинхронный и изолирован по серверам, старт не блокирует; тулы влетают в
  // реестр, когда клиент готов (buildToolSet видит со следующего хода).
  initMcp();

  // Поднять API-сервер, если включён в настройках. После
  // registerAllIpcHandlers — роутер входящих ходов (ipc/agent.ts) уже привязан.
  initApiServer();

  // Enforce strict Content-Security-Policy response headers on local renderer loads.
  installCspHeaderGuard(session.defaultSession);

  // Fork build hygiene: GA4 telemetry and auto-updater are permanently disabled.

  // Доступ к микрофону для голосового ввода (VAD → STT). Рендер дергает
  // getUserMedia только при включении микрофона — отдаём ему права на media.
  // Без явного хендлера в собранном приложении запрос может не сработать.
  // Для UI «Copy» на странице API разрешаем clipboard-sanitized-write.
  // При разрешении только media запись в буфер молча отклоняется.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'clipboard-sanitized-write');
  });

  // macOS: системный TCC-промпт на микрофон в собранном приложении сам не
  // появлялся, из-за чего getUserMedia отдавал ТИШИНУ (Whisper галлюцинировал
  // «Продолжение следует...»). Запрашиваем доступ явно — это поднимает системный
  // диалог при первом запуске. Fire-and-forget: окно не ждём (первый раз диалог,
  // дальше — мгновенный кэш TCC). Реальная выдача звука требует ещё и подписи
  // приложения (codesign) — без подписи TCC не привязывает грант к приложению.
  if (process.platform === 'darwin') {
    void systemPreferences.askForMediaAccess('microphone').catch(() => undefined);
  }

  // Поля панели About для Windows (имя/версия/копирайт/иконка; на Linux About —
  // свой диалог, см. about.ts) — до меню и трея, откуда её открывают.
  initAboutPanel();

  // Меню приложения (без File/View; DevTools в проде нет — см. app-menu.ts) — до окна,
  // чтобы оно не мелькнуло с дефолтным меню Electron.
  initAppMenu();

  createWindow(getThemePreference());

  // Иконка трея — после createWindow: команды меню адресуются окну Home.
  initTray();

  // Global Push-to-Talk hotkey (opt-in so background voice does not require ALWAYS mode).
  syncGlobalPttHotkey(store.get('globalPttHotkey'));

  // Миграционный мостик смены подписи macOS: в обычных релизах — no-op
  // (константа MIGRATION_DMG_URL = null), в миграционном — лог-строка «armed».
  initMigration();

  app.on('activate', function () {
    // hide-to-tray: окно Home обычно существует и просто спрятано —
    // клик по доку его показывает. Пересоздание — страховка на случай, когда окна
    // действительно нет (прежнее macOS-поведение).
    if (getMainWindow()) showMainWindow();
    else if (BrowserWindow.getAllWindows().length === 0) createWindow(getThemePreference());
  });
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Закрыть MCP-клиенты (stdio child-процессы) при выходе. Fire-and-forget:
// quit не ждём — процессы и так умрут с main, но штатное close() аккуратнее.
// markQuitting — hide-to-tray: с этого момента перехват close окна Home
// пропускает настоящее закрытие (Quit из трея / Cmd+Q), а не прячет окно.
app.on('before-quit', () => {
  markQuitting();
  unregisterGlobalPttHotkey();
  globalShortcut.unregisterAll();
  void closeMcp();
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
