import { ipcMain, BrowserWindow, screen } from 'electron';
import { join } from 'path';
import { is } from '@electron-toolkit/utils';
import type { ToolRisk } from '../agent/tools/registry';
import { createThemedWindow } from './theme';
import { hardenWebContents, SECURE_WEB_PREFERENCES } from '../security/electron-hardening';

// ============================================
// APPROVAL WINDOW — отдельное окно подтверждения вызова инструмента (домен `approval:`)
// ============================================
// Раньше approval всплывал инлайн-модалкой в окне Home. Проблема: в режиме компаньона
// окно Home может быть свёрнуто/скрыто — модалка не видна, а ход висит в ожидании
// решения. Поэтому подтверждение вынесено в ОТДЕЛЬНОЕ окно, которым владеет main:
// центрированное, поверх всего (выше компаньона), без записи в taskbar. Один путь и
// для обычного режима, и для компаньона — модалки в Home больше нет.
//
// Окно создаётся по требованию (когда оркестратор просит подтверждение) и
// УНИЧТОЖАЕТСЯ после решения — в простое не висит (ни в Dock, ни в taskbar). Грузит
// тот же index.html с маркером ?mode=approval (renderer ветвится на ApprovalPage).
//
// Решение доставляется обратно оркестратору через decisionHandler (= Orchestrator.
// approveTool), зарегистрированный из ipc/agent.ts. Запросы складываются в очередь
// (на случай нескольких вызовов в одном шаге) — окно показывает первый, остальные
// по мере решения. Закрытие окна пользователем при неснятых запросах = Deny.

/** Запрос подтверждения (то, что показываем в окне). Зеркалит событие toolApproval. */
export interface ApprovalRequest {
  id: string;
  name: string;
  label: string;
  args: unknown;
  risk: ToolRisk;
}

/** Решение пользователя. */
export type ApprovalDecision = 'allow' | 'allow-always' | 'deny';

let approvalWindow: BrowserWindow | null = null;
// Очередь неснятых запросов; queue[0] — то, что сейчас показано.
let queue: ApprovalRequest[] = [];
// Куда отдавать решение (Orchestrator.approveTool) — регистрируется из ipc/agent.ts.
let decisionHandler: ((id: string, decision: ApprovalDecision) => void) | null = null;

/** Зарегистрировать обработчик решения (резолвит ожидающий execute в оркестраторе). */
export function setApprovalDecisionHandler(
  fn: (id: string, decision: ApprovalDecision) => void,
): void {
  decisionHandler = fn;
}

function createApprovalWindow(): BrowserWindow {
  // Центрируем по дисплею, где сейчас курсор (корректно на мультимониторе).
  const cursor = screen.getCursorScreenPoint();
  const { workArea } = screen.getDisplayNearestPoint(cursor);
  const W = 460;
  const H = 360;
  const win = createThemedWindow(28, {
    width: W,
    height: H,
    x: Math.round(workArea.x + (workArea.width - W) / 2),
    y: Math.round(workArea.y + (workArea.height - H) / 2),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true, // не плодим запись в панели задач (Windows); в Dock окно и так не попадает
    title: 'Allow this action?',
    show: false,
    webPreferences: {
      ...SECURE_WEB_PREFERENCES,
      preload: join(__dirname, '../preload/index.js'),
    },
  });

  hardenWebContents(win, { allowExternalLinks: false });

  // Уровень 'floating' (как у компаньона; создаётся позже него — окажется поверх).
  // 'screen-saver' не используем — излишне высокий системный уровень.
  win.setAlwaysOnTop(true, 'floating');

  win.on('ready-to-show', () => {
    win.show();
    win.focus(); // фокус сразу — чтобы Esc/Enter/клик работали без предварительного клика
  });

  win.on('closed', () => {
    approvalWindow = null;
    // Окно закрыли (крестиком), а решения по оставшимся запросам нет → Deny.
    // Потеря фокуса сюда НЕ относится (окно alwaysOnTop, на blur не закрывается).
    const outstanding = queue;
    queue = [];
    for (const r of outstanding) decisionHandler?.(r.id, 'deny');
  });

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?mode=approval`);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), { search: 'mode=approval' });
  }

  return win;
}

// Отправить текущий головной запрос в окно (renderer на mount ещё и сам дёрнет
// approval:getRequest — поэтому потеря этого события до загрузки не страшна).
function pushHead(): void {
  if (approvalWindow && !approvalWindow.isDestroyed()) {
    approvalWindow.webContents.send('approval:request', queue[0] ?? null);
  }
}

/** Поставить запрос подтверждения в очередь и показать окно (создать при нужде). */
export function enqueueApprovalRequest(req: ApprovalRequest): void {
  queue.push(req);
  if (!approvalWindow || approvalWindow.isDestroyed()) {
    approvalWindow = createApprovalWindow();
  } else {
    pushHead();
  }
}

/**
 * Тихо закрыть окно (отмена/конец хода). Очередь чистим ДО закрытия — чтобы
 * обработчик 'closed' не трактовал оставшиеся как Deny (решения уже сняты
 * оркестратором при cancel). Безопасно звать, когда окна нет.
 */
export function closeApprovalWindow(): void {
  queue = [];
  if (approvalWindow && !approvalWindow.isDestroyed()) approvalWindow.close();
  approvalWindow = null;
}

// Применить решение: отдать оркестратору, снять из очереди, показать следующий или
// закрыть окно, если очередь пуста.
function applyDecision(id: string, decision: ApprovalDecision): void {
  const idx = queue.findIndex((r) => r.id === id);
  if (idx === -1) return; // устаревший/неизвестный id
  queue.splice(idx, 1);
  decisionHandler?.(id, decision);
  if (queue.length > 0) {
    pushHead();
  } else if (approvalWindow && !approvalWindow.isDestroyed()) {
    approvalWindow.close(); // очередь пуста — 'closed' никого не денит
  }
}

function isTrustedApprovalSender(sender: Electron.WebContents): boolean {
  return (
    !!approvalWindow &&
    !approvalWindow.isDestroyed() &&
    sender.id === approvalWindow.webContents.id
  );
}

export function registerApprovalHandlers(): void {
  // Only the dedicated approval BrowserWindow may query or decide pending approvals.
  ipcMain.handle('approval:getRequest', (event) => {
    if (!isTrustedApprovalSender(event.sender)) {
      console.warn('[Security] Rejected approval:getRequest from untrusted window', event.sender.id);
      return null;
    }
    return queue[0] ?? null;
  });

  ipcMain.on('approval:decide', (event, id: unknown, decision: unknown) => {
    if (!isTrustedApprovalSender(event.sender)) {
      console.warn('[Security] Rejected approval:decide from untrusted window', event.sender.id);
      return;
    }
    if (typeof id !== 'string') return;
    if (decision !== 'allow' && decision !== 'allow-always' && decision !== 'deny') return;
    applyDecision(id, decision);
  });
}
