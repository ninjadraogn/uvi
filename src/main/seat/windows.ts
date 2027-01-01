import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Screen } from 'electron';
import type { WindowSurface } from './ledge';
import { buildScrubbedEnv } from '../security/env';

export interface WindowFeed {
  request(trackedId?: number): void;
  close(): void;
}

export type OpenWindowFeed = (
  receive: (list: WindowSurface[]) => void,
  fail: (reason: string) => void,
) => WindowFeed;

function validWindow(row: WindowSurface): boolean {
  return (
    !!row &&
    Number.isSafeInteger(row.id) &&
    row.id > 0 &&
    typeof row.normal === 'boolean' &&
    (row.inMoveSize === undefined || typeof row.inMoveSize === 'boolean') &&
    [row.x, row.y, row.width, row.height].every(Number.isFinite) &&
    row.width > 0 &&
    row.height > 0
  );
}

type PixelScreen = Pick<Screen, 'screenToDipRect'> | Pick<Screen, 'screenToDipPoint'>;

// В Linux доступно преобразование точек. Важно пересчитать и начало,
// и конец прямоугольника, особенно на экране слева от основного.
export function seatScreen(
  screen: Pick<Screen, 'screenToDipRect' | 'screenToDipPoint'>,
): PixelScreen | undefined {
  if (process.platform === 'win32') return screen;
  if (process.platform === 'linux') return { screenToDipPoint: (p) => screen.screenToDipPoint(p) };
  return undefined;
}

// Core Graphics уже отдаёт точки. На Windows DWM отдаёт физические пиксели.
// null выбирает дисплей по прямоугольнику самой опоры. Окно компаньона в
// момент перехода ещё может находиться на мониторе с другим масштабом.
export function windowSurfaces(rows: unknown, pixels?: PixelScreen): WindowSurface[] | null {
  if (!Array.isArray(rows) || !rows.every(validWindow)) return null;
  if (!pixels) {
    for (const row of rows) if (!row.normal) row.macSystemLayer = true;
    return rows;
  }
  const surfaces: WindowSurface[] = [];
  for (const row of rows) {
    let bounds: Electron.Rectangle;
    if ('screenToDipRect' in pixels) bounds = pixels.screenToDipRect(null, row);
    else {
      const { x, y } = pixels.screenToDipPoint({ x: row.x, y: row.y });
      const end = pixels.screenToDipPoint({ x: row.x + row.width, y: row.y + row.height });
      bounds = { x, y, width: end.x - x, height: end.y - y };
    }
    if (bounds.width > 0 && bounds.height > 0) {
      const surface: WindowSurface = { ...bounds, id: row.id, normal: row.normal };
      if ('screenToDipRect' in pixels && row.inMoveSize) surface.inMoveSize = true;
      surfaces.push(surface);
    }
  }
  return surfaces;
}

// Один процесс на попытку посадки и всё последующее сидение. Следующее
// отпускание создаёт новый процесс, в том числе после отказа утилиты.
export function windowFeed(path: string, args: string[], pixels?: PixelScreen): OpenWindowFeed {
  return (receive, fail) => {
    const child = spawn(path, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: buildScrubbedEnv(),
    });
    const lines = createInterface({ input: child.stdout });
    let closed = false;
    const failed = (err: Error): void => {
      if (!closed) fail(err.message);
    };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    lines.on('error', failed);
    child.once('exit', (code) => {
      if (!closed) fail(`helper exited (${code})`);
    });
    lines.on('line', (line) => {
      if (closed) return;
      let rows: WindowSurface[] | null;
      try {
        rows = windowSurfaces(JSON.parse(line), pixels);
      } catch {
        return fail('invalid window list');
      }
      if (!rows) return fail('window list unavailable');
      receive(rows);
    });
    return {
      request: (trackedId) => {
        child.stdin.write(process.platform !== 'darwin' && trackedId ? `${trackedId}\n` : '\n');
      },
      close: () => {
        if (closed) return;
        closed = true;
        lines.close();
        child.stdin.end();
        if (child.exitCode === null && child.signalCode === null) child.kill();
      },
    };
  };
}
