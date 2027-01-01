import { spawn } from 'node:child_process';
import type { BrowserWindow } from 'electron';
import type { CompanionRegion } from '../preload/api/companion';
import { buildScrubbedEnv } from './security/env';

// Заголовок для native/companion-seat/x11/input.go и отрезки в DIP.
// Путь, XID окна и ширину полосы ресайза определяет только main.
export function regionPacket(
  { width, height, spans }: Omit<CompanionRegion, 'id'>,
  edge: number,
): Buffer | undefined {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 32767 ||
    height > 32767 ||
    !(spans instanceof Uint16Array) ||
    spans.length % 4 ||
    spans.length > 8192 * 4
  )
    return;
  const packet = Buffer.allocUnsafe(8 + spans.byteLength);
  packet.writeUInt16LE(width, 0);
  packet.writeUInt16LE(height, 2);
  packet.writeUInt16LE(Math.min(edge, width, height), 4);
  packet.writeUInt16LE(spans.length / 4, 6);
  for (let i = 0; i < spans.length; i++) packet.writeUInt16LE(spans[i], 8 + i * 2);
  return packet;
}

const empty = regionPacket({ width: 1, height: 1, spans: new Uint16Array() }, 0)!;

export interface InputRegion {
  update(active: boolean, edge: number): void;
}

// В X11 и XWayland Electron может не заметить движение над чужим окном.
// Публикуем ShapeInput до первого нажатия, не дожидаясь движения мыши.
// В полёте один запрос, при задержке хранится только последний кадр.
export function bindX11Region(
  win: BrowserWindow,
  path: string,
  xid: number,
  fallback: () => void,
): InputRegion {
  const page = win.webContents;
  const ipc = page.ipc;
  const child = spawn(path, ['--input-region', `--host-pid=${process.pid}`, `--companion=${xid}`], {
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: buildScrubbedEnv(),
  });
  let closed = false;
  let sequence = 0;
  let request: number | null = null;
  let edge = 0;
  let pending: Buffer | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stale: ReturnType<typeof setTimeout> | undefined;
  let confirmed = false;
  let sentSpans = 0;

  function close(): void {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    clearTimeout(stale);
    ipc.off('companion:region', receive);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }

  function fail(reason: string): void {
    if (closed) return;
    close();
    if (win.isDestroyed() || page.isDestroyed()) return;
    console.warn(`[Companion] X11 input region unavailable: ${reason}. Using cursor polling.`);
    if (request !== null) page.send('companion:regionRequest', null);
    fallback();
  }

  function send(packet: Buffer): void {
    if (closed) return;
    if (timeout) {
      pending = packet;
      return;
    }
    timeout = setTimeout(() => fail('helper timeout'), 1500);
    sentSpans = packet.readUInt16LE(6);
    child.stdin.write(packet);
  }

  function receive(event: Electron.IpcMainEvent, region: CompanionRegion): void {
    if (closed || request === null || region?.id !== request || win.isDestroyed()) return;
    if (event.senderFrame !== page.mainFrame) return;
    const [width, height] = win.getContentSize();
    if (region.width !== width || region.height !== height) return;
    const packet = regionPacket(region, edge);
    if (!packet) return;
    clearTimeout(stale);
    stale = setTimeout(() => send(empty), 250);
    send(packet);
  }

  const error = (err: Error): void => fail(err.message);
  child.on('error', error);
  child.stdin.on('error', error);
  child.stdout.on('error', error);
  child.once('exit', (code) => fail(`helper exited (${code})`));
  child.stdout.on('data', (ack: Buffer) => {
    if (closed) return;
    if (ack.length !== 1 || ack[0] !== 1 || !timeout) return fail('invalid response');
    clearTimeout(timeout);
    timeout = undefined;
    if (!confirmed && sentSpans > 0) {
      confirmed = true;
      console.info(`[Companion] X11 input region ready: spans=${sentSpans}`);
    }
    const next = pending;
    pending = undefined;
    if (next) send(next);
  });
  ipc.on('companion:region', receive);
  // При сохранённом полном пропуске мыши запросов от страницы не будет.
  win.on('show', () => {
    if (request === null) send(empty);
  });
  win.once('closed', close);

  return {
    update(active, resizeEdge) {
      if (closed || win.isDestroyed() || page.isDestroyed()) return;
      if (active === (request !== null) && (!active || edge === resizeEdge)) return;
      edge = resizeEdge;
      request = active ? ++sequence : null;
      clearTimeout(stale);
      send(empty);
      page.send('companion:regionRequest', request);
    },
  };
}
