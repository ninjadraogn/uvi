import { resolve } from 'path';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'fs';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import license, { type Dependency } from 'rollup-plugin-license';

// ── Прод-сборка ────────────────────────────────────────────────
// `electron-vite build` минифицирует все три части (esbuild — заодно срезает комментарии) и
// пишет hidden source maps: карты лежат рядом с бандлами в out/, но ссылки на них в коде нет.
// В пакет карты не едут ('!**/*.map' в electron-builder.yml). Для расшифровки стеков
// повторяем сборку из тега релиза. keepNames сохраняет имена функций.
// `electron-vite dev` (command 'serve') собирается как раньше — без минификации.

// Лицензии, с которыми сторонний код может попасть в бандл. Копилефта (GPL/LGPL/AGPL/MPL…) тут нет:
// такая зависимость в бандле роняет сборку (failOnViolation). Выражение проверяет spdx-satisfies
// плагина: «MIT OR GPL-3.0» проходит (выбираем MIT), «Apache-2.0 AND BSD-3-Clause» — тоже.
const ALLOWED_LICENSES =
  '(MIT OR MIT-0 OR ISC OR BSD-2-Clause OR BSD-3-Clause OR 0BSD OR Apache-2.0 OR BlueOak-1.0.0 ' +
  'OR Python-2.0 OR Zlib OR CC0-1.0 OR Unlicense OR WTFPL OR CC-BY-4.0 OR OFL-1.1)';

// Пакеты, попавшие в бандлы всех трёх частей. electron-vite собирает main → preload → renderer
// последовательно в одном процессе с одним загруженным конфигом, поэтому Map на уровне модуля
// копит зависимости всех частей, а итоговый файл пишет сборка renderer (последняя).
const bundledDependencies = new Map<string, Dependency>();

// Сбор лицензий вбандленного кода. Объектная форма thirdParty обязательна: в функциональной
// форме плагин не применяет allow. Вынесенные зависимости main плагин не видит — они едут в asar
// отдельными пакетами со своими LICENSE-файлами.
function collectLicenses(): Plugin {
  return license({
    thirdParty: {
      output: (dependencies) => {
        for (const dependency of dependencies) {
          bundledDependencies.set(`${dependency.name}@${dependency.version}`, dependency);
        }
      },
      allow: { test: ALLOWED_LICENSES, failOnViolation: true, failOnUnlicensed: false },
      multipleVersions: true,
    },
  });
}

// Упомянут ли пакет в ручной части: имя целиком, не как кусок другого имени (react ≠ react-dom).
function isCoveredManually(name: string, manual: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w@./-])${escaped}([^\\w./-]|$)`, 'm').test(manual);
}

function formatDependency(dependency: Dependency, manual: string): string {
  const repository =
    typeof dependency.repository === 'string' ? dependency.repository : dependency.repository?.url;
  const source = (repository || dependency.homepage || '').replace(/^git\+/, '');
  const lines = [
    `${dependency.name}@${dependency.version}`,
    `License: ${dependency.license ?? 'not specified'}`,
  ];
  if (source) lines.push(`Source: ${source}`);
  const missingText = isCoveredManually(dependency.name ?? '', manual)
    ? 'No license file is included in the npm package; its license text is reproduced in Part 1.'
    : 'No license file is included in the npm package.';
  lines.push('', dependency.licenseText?.trim() || missingText);
  if (dependency.noticeText) lines.push('', 'NOTICE:', '', dependency.noticeText.trim());
  return lines.join('\n');
}

// THIRD_PARTY_NOTICES.txt = вступление + часть 1 (ручная, build/third-party-notices.txt:
// компоненты не из npm — модели, wasm, шрифт, Electron) + часть 2 (вбандленные пакеты,
// генерируется). В пакет файл кладёт extraResources из out/ — рядом с приложением, не в asar.
function writeThirdPartyNotices(): Plugin {
  return {
    name: 'uvi:third-party-notices',
    apply: 'build',
    writeBundle() {
      const { version } = JSON.parse(readFileSync(resolve('package.json'), 'utf-8'));
      const rule = '='.repeat(80);
      const separator = '-'.repeat(80);
      const intro = [
        'THIRD-PARTY SOFTWARE NOTICES',
        `Uvi ${version}`,
        rule,
        '',
        "The MIT License in LICENSE.txt applies to Uvi's own code and documentation",
        'unless otherwise indicated. It does not cover the Uvi name, logos, icons,',
        'character artwork, avatar files, screenshots, animation clips or model weights.',
        '',
        'Third-party components retain their own licenses, reproduced or referenced below.',
        '',
        'Part 1 covers components outside npm (models, WebAssembly modules, fonts, Electron',
        'and Chromium) and license texts that npm packages do not include.',
        "Part 2 covers the npm packages compiled into the application's JavaScript code.",
        '',
        'npm packages that ship with Uvi as separate modules (app.asar/node_modules and',
        'mcp-stdio/node_modules) keep their license files in their package folders.',
      ].join('\n');
      const manual = readFileSync(resolve('build/third-party-notices.txt'), 'utf-8').trim();
      const dependencies = [...bundledDependencies.values()].sort((a, b) =>
        `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
      );
      // Пакет без файла лицензии, чей текст не дописан в ручную часть, — пробел в уведомлениях:
      // текст взять из репозитория автора и добавить в build/third-party-notices.txt.
      for (const dependency of dependencies) {
        if (!dependency.licenseText && !isCoveredManually(dependency.name ?? '', manual)) {
          this.warn(
            `${dependency.name}@${dependency.version} has no license file and is not covered in ` +
              'build/third-party-notices.txt',
          );
        }
      }
      const packages = dependencies.map(
        (dependency) => `${separator}\n${formatDependency(dependency, manual)}`,
      );
      const generated = [
        'PART 2. NPM PACKAGES COMPILED INTO THE APPLICATION CODE',
        rule,
        '',
        ...packages,
      ].join('\n');
      writeFileSync(
        resolve('out/THIRD_PARTY_NOTICES.txt'),
        `${intro}\n\n\n${manual}\n\n\n${generated}\n`,
      );
    },
  };
}

// Для dev и preview собираем локальную версию вне asar. Если нет компилятора,
// доступен обычный перенос. При упаковке утилита обязательна для целевой ОС.
function seatHelper(): Plugin {
  const script = resolve('build/seat-helper.cjs');
  const inputs =
    process.platform === 'linux'
      ? ['x11/main.go', 'x11/windows.go', 'x11/input.go', 'x11/go.mod', 'x11/go.sum']
      : process.platform === 'win32'
        ? ['win32/main_windows.go', 'win32/surfaces.go']
        : ['macos/windows.swift'];
  return {
    name: 'uvi:seat-helper',
    buildStart() {
      this.addWatchFile(script);
      for (const file of inputs) this.addWatchFile(resolve('native/companion-seat', file));
    },
    writeBundle() {
      try {
        execFileSync(process.execPath, [script], { stdio: 'inherit', windowsHide: true });
      } catch {
        this.warn(
          process.platform === 'darwin'
            ? 'Could not build the macOS window helper. Check Xcode Command Line Tools.'
            : 'Could not build the window helper. Check Go and the build output above.',
        );
      }
    },
  };
}

export default defineConfig(({ command }) => {
  const isBuild = command === 'build';
  // Fork build hygiene: GA4 telemetry and auto-update feed injection are permanently disabled.
  const ga4 = null;
  const devFeed = null;
  // Независимое отключение слоёв без изменения настроек профиля.
  const define = {
    __UVI_OPENANI__: 'true',
    __UVI_IDLE_ANIMATIONS__: 'true',
  };
  const productionBuild = isBuild
    ? { minify: 'esbuild' as const, sourcemap: 'hidden' as const }
    : {};
  const esbuild = isBuild ? { keepNames: true } : undefined;

  return {
    main: {
      // В preload и renderer не передаём ни адрес сервера, ни данные GA4.
      define: {
        ...define,
        __UVI_GA4__: JSON.stringify(ga4),
        __UVI_DEV_UPDATE_FEED__: JSON.stringify(devFeed),
      },
      build: {
        ...productionBuild,
        // electron-vite по умолчанию экстернализирует все dependencies (require из
        // node_modules в рантайме). any-ascii — ESM-only пакет (type:module): require()
        // такого в CJS-бандле возвращает namespace-объект {default} вместо функции
        // (Node require(esm)) — поэтому его, наоборот, ВБАНДЛИВАЕМ (rollup сведёт
        // ESM→CJS с корректным интеропом). Паттерн для любых будущих ESM-only deps main.
        externalizeDeps: {
          exclude: ['any-ascii'],
        },
        rollupOptions: {
          input: {
            index: resolve('src/main/index.ts'),
            // beforePack проверяет наличие openani.js независимо от включения жестов.
            openani: resolve('src/main/openani/child.ts'),
          },
          // ElevenLabs SDK не бандлим в main — оставляем внешним (require из node_modules
          // в рантайме; electron-builder включает dependencies в пакет). Бандлинг его
          // транзитивных deps (ws/node-fetch с условными require) ломок и не нужен.
          external: ['@elevenlabs/elevenlabs-js'],
        },
      },
      esbuild,
      plugins: [
        ...(isBuild ? [collectLicenses()] : []),
        ...(['darwin', 'win32', 'linux'].includes(process.platform) ? [seatHelper()] : []),
      ],
    },
    preload: {
      define,
      build: productionBuild,
      esbuild,
      plugins: isBuild ? [collectLicenses()] : [],
    },
    renderer: {
      define,
      resolve: {
        alias: {
          '@renderer': resolve('src/renderer/src'),
        },
      },
      build: productionBuild,
      esbuild,
      plugins: [react(), ...(isBuild ? [collectLicenses(), writeThirdPartyNotices()] : [])],
      css: {
        preprocessorOptions: {
          scss: {
            // Миксины Mantine подключаем через @use в тех SCSS-файлах, где они нужны.
          },
        },
      },
    },
  };
});
