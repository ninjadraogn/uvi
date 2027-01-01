import { app, net } from 'electron';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { getMainWindow, markQuitting } from './window';
import { getWorkspaceDir } from './paths';
import { buildScrubbedEnv } from './security/env';

// При смене Team ID на macOS Squirrel.Mac отклонит обновление с новой подписью.
// Переходный релиз предлагает скачать dmg. UI «Install» запускает помощник
// и завершает Uvi. После открытия образа пользователь переносит Uvi в Applications.
//
// MIGRATION_DMG_URL задаём только для переходного релиза. После его сборки
// обязательно вернуть null. В обычной версии в журнале не должно быть строки
// «[migration] bridge release armed», иначе плашка появится повторно.
export const MIGRATION_DMG_URL: string | null = null;

/** offer — кнопка Download; downloading — прогресс-бар; ready — «Install». */
export type MigrationPhase = 'offer' | 'downloading' | 'ready';

export interface MigrationState {
  /** true только в миграционном релизе на macOS — иначе UI-плашка не рендерится. */
  armed: boolean;
  phase: MigrationPhase;
  /** Прогресс скачивания 0–100 (для phase 'downloading'). */
  progress: number;
}

const ARMED = MIGRATION_DMG_URL !== null && process.platform === 'darwin';

let state: MigrationState = { armed: ARMED, phase: 'offer', progress: 0 };
let downloadedPath: string | null = null;

export function getMigrationState(): MigrationState {
  return state;
}

function setState(next: MigrationState): void {
  state = next;
  getMainWindow()?.webContents.send('migration:changed', state);
}

/** Кнопка Download: скачать dmg нового поколения в системную Downloads. */
export async function startMigrationDownload(): Promise<void> {
  if (!ARMED || state.phase === 'downloading' || MIGRATION_DMG_URL === null) return;
  setState({ armed: true, phase: 'downloading', progress: 0 });
  try {
    const res = await net.fetch(MIGRATION_DMG_URL);
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    const name = decodeURIComponent(
      new URL(MIGRATION_DMG_URL).pathname.split('/').pop() || 'Uvi.dmg',
    );
    const target = join(app.getPath('downloads'), name);
    const out = createWriteStream(target);
    const reader = res.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      // Дожидаемся записи каждого чанка (backpressure): 260 МБ не копим в памяти.
      await new Promise<void>((resolve, reject) =>
        out.write(value, (e) => (e ? reject(e) : resolve())),
      );
      if (total > 0) {
        const progress = Math.min(99, Math.round((received / total) * 100));
        if (progress !== state.progress) setState({ armed: true, phase: 'downloading', progress });
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.on('error', reject);
      out.end(() => resolve());
    });
    downloadedPath = target;
    console.log(`[migration] dmg downloaded to ${target}`);
    setState({ armed: true, phase: 'ready', progress: 100 });
  } catch (e) {
    // Оффлайн/оборвалось — возвращаем кнопку Download (повторный клик = новая
    // попытка, файл перезаписывается), подробности в файл-лог.
    console.error('[migration] download failed:', e instanceof Error ? e.message : e);
    setState({ armed: true, phase: 'offer', progress: 0 });
  }
}

/** Кнопка «Install»: по-настоящему выйти и смонтировать dmg. */
export function quitAndInstallMigration(): void {
  if (!ARMED || state.phase !== 'ready' || !downloadedPath) return;
  console.log('[migration] quit & install: quitting, dmg will mount after process exit');
  // Пока процесс держит файлы Uvi.app, Finder может отказать в замене
  // приложения с ошибкой -8087. Без markQuitting окно просто скроется
  // в трей и помощник напрасно прождёт до конца цикла.
  markQuitting();
  // Дочерние процессы Electron и MCP могут пережить главный процесс.
  // Проверка по имени процесса пропускала часть открытых файлов. Помощник
  // опрашивает lsof по каталогу Uvi.app и открывает dmg, когда файлы
  // освободятся или закончится цикл из 60 попыток с секундной паузой.
  // Ход ожидания записываем в workspace/logs/migration-install.log.
  const bundleRoot = process.execPath.includes('.app/')
    ? process.execPath.slice(0, process.execPath.indexOf('.app/') + 4)
    : process.execPath;
  const script = [
    `log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $1" >> "$MIG_LOG"; }`,
    `log "install helper: waiting for bundle to be free ($APP_BUNDLE)"`,
    `n=0`,
    `while [ $n -lt 60 ]; do`,
    `  h=$(lsof +D "$APP_BUNDLE" 2>/dev/null | sed -n '2,4p')`,
    `  if [ -z "$h" ]; then break; fi`,
    `  if [ $n -eq 0 ]; then log "holders: $h"; fi`,
    `  n=$((n+1)); sleep 1`,
    `done`,
    `log "bundle free after ~$n s, mounting dmg"`,
    `open "$DMG_PATH"`,
    `log "open exited rc=$?"`,
  ].join('\n');
  spawn('/bin/sh', ['-c', script], {
    shell: false,
    detached: true,
    stdio: 'ignore',
    env: buildScrubbedEnv({
      APP_BUNDLE: bundleRoot,
      DMG_PATH: downloadedPath,
      MIG_LOG: join(getWorkspaceDir(), 'logs', 'migration-install.log'),
    }),
  }).unref();
  app.quit();
}

/** Лог-строка при старте миграционного релиза (диагностика дня Х). */
export function initMigration(): void {
  if (ARMED) console.log(`[migration] bridge release armed, dmg url: ${MIGRATION_DMG_URL}`);
}
