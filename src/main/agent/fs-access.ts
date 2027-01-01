// ============================================
// FS ACCESS — разрешённые папки для встроенных файловых инструментов
// ============================================
// Профиль хранит список корней в agentFsRoots. Пользователь меняет его в UI
// «Settings → Security → File access». Разрешение на вызов инструмента не
// отменяет проверку пути.
// Для чтения проверяем существующий путь после realpath. Для записи и удаления
// проверяем родительскую папку и саму цель. При копировании и перемещении
// проверяем и источник, и место назначения (resolveCopyMoveDest).
//
// Кросс-платформенность: дефолтные папки резолвим через `app.getPath` (Desktop/
// Documents/Downloads на любой ОС), пути НЕ хардкодим. Сравнение путей —
// регистронезависимое на macOS/Windows, регистрозависимое на Linux.

import { promises as fsp } from 'node:fs';
import { store } from '../store';
import {
  canonicalizeRoots,
  expandTildePath,
  isWithinRoot,
  normalizeAbsoluteInputPath,
  resolveCopyMoveDestWithinRoots,
  resolvePathWithinRoots,
  resolveWriteTargetWithinRoots,
  sameNormalizedPath,
} from '../security/path-containment';

/** Два пути указывают на одну директорию (с учётом регистра ОС)? */
export function samePath(a: string, b: string): boolean {
  return sameNormalizedPath(a, b);
}

export function expandTilde(p: string): string {
  return expandTildePath(p);
}

/** Результат нормализации пользовательского пути (до realpath/containment). */
export type NormalizeResult = { ok: true; abs: string } | { ok: false; error: string };

export function normalizeInputPath(input: string): NormalizeResult {
  return normalizeAbsoluteInputPath(input);
}

/**
 * Default File Access roots on first run: EMPTY array.
 * Users must explicitly choose a dedicated folder in Settings → Security → File access
 * rather than silently granting access to Desktop, Documents, and Downloads.
 */
function defaultRoots(): string[] {
  return [];
}

/**
 * Текущий белый список корней. Семантика «не задано» vs «пусто»:
 * - ключ `undefined` (первый запуск) → сидим дефолты [Desktop, Documents, Downloads]
 *   и ПЕРСИСТИМ (чтобы пользователь сразу видел их в таблице настроек);
 * - явный `[]` (пользователь удалил все) → уважаем, НЕ воскрешаем дефолт.
 */
export function getAgentFsRoots(): string[] {
  const v = store.get('agentFsRoots');
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string');
  }
  const seeded = defaultRoots();
  store.set('agentFsRoots', seeded);
  return seeded;
}

/** Результат добавления корня (валидация — ожидаемые пользовательские ошибки, не throw). */
export type AddFsRootResult = { ok: true; roots: string[] } | { ok: false; error: string };

/**
 * Добавить корень в белый список (по выбору директории или ручному вводу). Валидируем
 * на стороне main: путь существует, это директория (не файл), нормализуем через
 * realpath (раскрываем симлинки — каноничная форма для последующего containment-чека).
 * Дубли (тот же путь) — no-op c `ok:true`.
 */
export async function addAgentFsRoot(input: string): Promise<AddFsRootResult> {
  const n = normalizeInputPath(input);
  if (!n.ok) return { ok: false, error: n.error };

  let real: string;
  try {
    real = await fsp.realpath(n.abs);
  } catch {
    return { ok: false, error: 'That path does not exist.' };
  }

  let isDir = false;
  try {
    isDir = (await fsp.stat(real)).isDirectory();
  } catch {
    return { ok: false, error: 'That path could not be read.' };
  }
  if (!isDir) return { ok: false, error: 'That path is a file — choose a folder.' };

  const roots = getAgentFsRoots();
  if (roots.some((r) => samePath(r, real))) {
    return { ok: true, roots }; // уже в списке — не плодим дубль
  }
  const next = [...roots, real];
  store.set('agentFsRoots', next);
  return { ok: true, roots: next };
}

/** Убрать корень из белого списка (крестик в таблице настроек). Возвращает новый список. */
export function removeAgentFsRoot(target: string): string[] {
  const next = getAgentFsRoots().filter((r) => !samePath(r, target));
  store.set('agentFsRoots', next);
  return next;
}

// ============================================
// CONTAINMENT — граница доступа для ФС-инструментов
// ============================================

/** `target` лежит внутри `root` (или равен ему)? Uses path.relative() containment. */
export function isWithin(root: string, target: string): boolean {
  return isWithinRoot(root, target);
}

/**
 * Разрешённые корни в каноничной форме (realpath), только существующие.
 */
export async function getExistingRealRoots(): Promise<string[]> {
  return canonicalizeRoots(getAgentFsRoots());
}

/** Результат проверки пути на принадлежность белому списку. */
export type ResolveResult = { ok: true; real: string } | { ok: false; error: string };

export async function resolveWithinRoots(input: string): Promise<ResolveResult> {
  return resolvePathWithinRoots(input, getAgentFsRoots());
}

/** Результат резолва ЦЕЛИ записи (файл может ещё не существовать — пишем по родителю). */
export type WriteResolveResult =
  | { ok: true; real: string; exists: boolean }
  | { ok: false; error: string };

export async function resolveWriteTarget(input: string): Promise<WriteResolveResult> {
  return resolveWriteTargetWithinRoots(input, getAgentFsRoots());
}

/** Результат резолва назначения move/copy. */
export type DestResolveResult =
  | { ok: true; real: string; exists: boolean }
  | { ok: false; error: string };

export async function resolveCopyMoveDest(
  dest: string,
  sourceBase: string,
): Promise<DestResolveResult> {
  return resolveCopyMoveDestWithinRoots(dest, sourceBase, getAgentFsRoots());
}
