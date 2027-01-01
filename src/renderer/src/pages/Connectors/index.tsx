import { useEffect, useRef, useState } from 'react';
import {
  ActionIcon,
  Alert,
  Button,
  Group,
  Loader,
  Modal,
  ScrollArea,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
  Textarea,
  Title,
  Tooltip,
} from '@mantine/core';
import {
  IconPlugConnected,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconWorld,
} from '@tabler/icons-react';
import { Trans, useTranslation } from 'react-i18next';
import {
  useConnectorsStore,
  type Connector,
  type ConnectorDraft,
  type ConnectorTransport,
  type ConnectorAuth,
  type TestConnectInput,
  type McpTestResult,
  type OAuthPageLabels,
  type TarballPick,
  type TrustedChat,
} from '@renderer/store/useConnectorsStore';
import { ConnectorCard } from './ConnectorCard';
import { presetDescription, presetWatchUi } from './preset-i18n';

// Раздел Connectors — внешние MCP-серверы как источник инструментов агента.
// Данные и мутации — через useConnectorsStore (тонкая обёртка над IPC). Здесь — фильтр,
// модалка add/edit/configure и оркестрация колбэков карточки. Транспорты http/sse/stdio рабочие;
// у stdio args/env редактируемы (в т.ч. у пресета — override дефолта каталога, очистка = reset);
// custom stdio ставится из npm-реестра ИЛИ локального тарбола npm pack;
// OAuth — двухшаговый Sign in → Connect.
// Тексты — i18n-неймспейс `connectors`; опции селектов — внутри компонента
// (переведённые подписи). Динамика из main (watchUi-подсказки пресетов, подпись кнопки
// signIn.label, тексты ошибок сети/сервера) показывается как есть.

type Filter = 'all' | 'connected' | 'preset' | 'custom';

// Источник stdio-пакета custom-коннектора: npm-реестр (как раньше) или локальный
// тарбол `npm pack` (.tgz) — для разработчиков, проверяющих свой сервер до публикации.
type PkgSource = 'npm' | 'local';

// --- args поля Arguments ↔ string[] ---
// Парсим как в терминале: разделители — пробелы И переносы строк; значение с пробелами берётся в
// кавычки (одинарные/двойные). Это снимает грабли «--browser chrome в одну строку» (раньше резали
// только по \n → выходил один кривой токен с пробелом) и при этом сохраняет пути с пробелами.
function tokenizeArgs(text: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  return tokens;
}

// Сохранённые args → текст поля: по строке на аргумент (читаемо); значение с пробелом — в кавычках,
// чтобы round-trip через tokenizeArgs не разбил его на части.
function argsToText(args: string[]): string {
  return args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join('\n');
}

function ConnectorsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation('connectors');
  const { t: tCommon } = useTranslation('common');
  const { t: tLayout } = useTranslation('layout');

  const TRANSPORT_OPTIONS = [
    { value: 'http', label: t('form.transportHttp') },
    { value: 'sse', label: t('form.transportSse') },
    { value: 'stdio', label: t('form.transportStdio') },
  ];
  const AUTH_OPTIONS = [
    { value: 'none', label: t('form.authNone') },
    { value: 'apikey', label: t('form.authApiKey') },
    { value: 'oauth', label: t('form.authOauth') },
  ];
  const PKG_SOURCE_OPTIONS = [
    { value: 'npm', label: t('form.pkgNpm') },
    { value: 'local', label: t('form.pkgLocal') },
  ];

  const connectors = useConnectorsStore((s) => s.connectors);
  const refreshList = useConnectorsStore((s) => s.refreshList);
  const refresh = useConnectorsStore((s) => s.refresh);
  const addCustom = useConnectorsStore((s) => s.addCustom);
  const updateCustom = useConnectorsStore((s) => s.updateCustom);
  const configurePreset = useConnectorsStore((s) => s.configurePreset);
  const removeConnector = useConnectorsStore((s) => s.remove);
  const disableInOtherProfiles = useConnectorsStore((s) => s.disableInOtherProfiles);
  const setEnabled = useConnectorsStore((s) => s.setEnabled);
  const testConnect = useConnectorsStore((s) => s.testConnect);
  const pickTarball = useConnectorsStore((s) => s.pickTarball);
  const oauthLogin = useConnectorsStore((s) => s.oauthLogin);
  const oauthCancel = useConnectorsStore((s) => s.oauthCancel);
  const oauthLogout = useConnectorsStore((s) => s.oauthLogout);
  const signIn = useConnectorsStore((s) => s.signIn);
  const signInCancel = useConnectorsStore((s) => s.signInCancel);
  const authStatus = useConnectorsStore((s) => s.authStatus);
  const setWatchPolicy = useConnectorsStore((s) => s.setWatchPolicy);
  const getDisabledTools = useConnectorsStore((s) => s.getDisabledTools);
  const setToolEnabled = useConnectorsStore((s) => s.setToolEnabled);
  const approveTarballHash = useConnectorsStore((s) => s.approveTarballHash);
  const approveToolsHash = useConnectorsStore((s) => s.approveToolsHash);
  const setTargetProfile = useConnectorsStore((s) => s.setTargetProfile);
  const grantProfileAccess = useConnectorsStore((s) => s.grantProfileAccess);

  const [disabledMcpTools, setDisabledMcpTools] = useState<Record<string, boolean>>({});
  const [profileOptions, setProfileOptions] = useState<{ value: string; label: string }[]>([]);
  const [securityBusy, setSecurityBusy] = useState(false);

  useEffect(() => {
    void getDisabledTools().then(setDisabledMcpTools);
    void window.electronProfiles.list().then((list) => {
      setProfileOptions(list.map((p) => ({ value: p.id, label: p.name })));
    });
  }, [getDisabledTools]);

  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [refreshing, setRefreshing] = useState(false);
  // Коннекторы, по которым прямо сейчас идёт сетевая операция (toggle подключения) —
  // карточка показывает блюр-оверлей с лоадером. Подключение через main блокирующее
  // (refreshMcp ждёт коннекта), поэтому свежий статус приходит уже готовым — локальный
  // флаг даёт обратную связь на время этого ожидания.
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());

  function markBusy(id: string, busy: boolean): void {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  // Модалка add/edit/configure.
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Connector | null>(null); // null → новый кастомный
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [transport, setTransport] = useState<ConnectorTransport>('http');
  const [url, setUrl] = useState('');
  const [pkg, setPkg] = useState(''); // stdio — имя npm-пакета
  // stdio custom: источник пакета + выбранный локальный тарбол (путь/имя/версия).
  const [pkgSource, setPkgSource] = useState<PkgSource>('npm');
  const [tarball, setTarball] = useState<TarballPick | null>(null);
  const [picking, setPicking] = useState(false); // открыт нативный диалог выбора .tgz
  const [argsText, setArgsText] = useState(''); // stdio — аргументы (пробелы/переносы + кавычки)
  const [envRows, setEnvRows] = useState<{ key: string; value: string }[]>([]); // stdio — env key/value
  // Плейсхолдеры-примеры для value-инпутов env по ключу (только пресеты; custom — пусто). UI-подсказка.
  const [envPlaceholders, setEnvPlaceholders] = useState<Record<string, string>>({});
  const [auth, setAuth] = useState<ConnectorAuth>('none');
  const [apiKey, setApiKey] = useState('');
  const [oauthClientId, setOauthClientId] = useState('');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Только что прошёл OAuth-вход в этой сессии модалки — показываем «Signed in» (кнопка → Connect).
  const [signedIn, setSignedIn] = useState(false);
  // Пост-коннектный вход: статус (null — неизвестно/проверяем) + флаги проверки/входа.
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [authChecking, setAuthChecking] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  // Интервал поллинга статуса, пока пользователь завершает вход в браузере (tool-вход, awaiting).
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Флаг отмены — чтобы после Cancel не показывать ошибку от прерванного spawn-входа (Gmail).
  const signInCancelled = useRef(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<McpTestResult | null>(null);
  // Watch-политика: Owner ID / доверенные чаты / озвучка — секция watch-коннектора.
  const [ownerId, setOwnerId] = useState('');
  const [trustedRows, setTrustedRows] = useState<
    { chatId: string; label: string; respondTo: TrustedChat['respondTo'] }[]
  >([]);
  const [watchVoice, setWatchVoice] = useState(true);
  const [policySaving, setPolicySaving] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);

  // Подтверждение удаления — по id, а коннектор берётся из списка: после «Выключить в
  // этих профилях» модалка сразу видит обновлённое usedInProfiles.
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const deleteTarget = (connectors ?? []).find((c) => c.id === deleteId) ?? null;
  const usedIn = deleteTarget?.usedInProfiles ?? [];
  const [deleting, setDeleting] = useState(false);

  // Перечитываем список при заходе на страницу (мог измениться из других мест/правок файла).
  useEffect(() => {
    void refreshList().catch((e) => setError(t('errors.load', { error: String(e) })));
    // t намеренно вне deps: смена языка не должна перезапускать загрузку списка.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshList]);

  // Не оставляем таймер поллинга входа при уходе со страницы.
  useEffect(
    () => () => {
      if (pollRef.current) clearInterval(pollRef.current);
    },
    [],
  );

  async function doRefresh(): Promise<void> {
    setRefreshing(true);
    setError(null);
    try {
      await refresh();
    } catch (e) {
      setError(t('errors.refresh', { error: String(e) }));
    } finally {
      setRefreshing(false);
    }
  }

  const isPreset = editing?.source === 'preset';
  const isOAuth = auth === 'oauth';
  const isConfigured = !!editing?.configured;
  const isEnabled = !!editing?.enabled;
  // Поля clientId/secret: у кастомного OAuth (опц.) и у пресета, который требует юзерские creds
  // (напр. Gmail); обычные OAuth-пресеты (DCR) кредов не показывают.
  const showOAuthCreds = isOAuth && (!isPreset || !!editing?.requiresClientCreds);
  // Редакторы Arguments/Env у stdio РАЗДЕЛЬНО: новый custom — оба; существующий коннектор — по своим
  // флагам (custom всегда true; пресет — opt-in из каталога). Скрытый блок не правим и не шлём. Так у
  // токен/creds-пресетов виден только Env, а Arguments (нужный по сути лишь Playwright) не смущает.
  const showStdioArgs = transport === 'stdio' && (editing ? editing.editableArgs : true);
  const showStdioEnv = transport === 'stdio' && (editing ? editing.editableEnv : true);

  function openAddCustom(): void {
    setEditing(null);
    setName('');
    setDescription('');
    setTransport('http');
    setUrl('');
    setPkg('');
    setPkgSource('npm');
    setTarball(null);
    setArgsText('');
    setEnvRows([]);
    setEnvPlaceholders({}); // custom — без примеров формата
    setAuth('none');
    setApiKey('');
    setOauthClientId('');
    setOauthClientSecret('');
    setFormError(null);
    setTestResult(null);
    setSignedIn(false);
    setAuthed(null);
    setSigningIn(false);
    setModalOpen(true);
  }

  function openConnector(c: Connector): void {
    setEditing(c);
    setName(c.name);
    setDescription(c.description);
    setTransport(c.transport);
    setUrl(c.url ?? '');
    setPkg(c.package ?? '');
    // Локальный источник: версия в списке не хранится — покажем путь и имя пакета.
    setPkgSource(c.packageTarball ? 'local' : 'npm');
    setTarball(
      c.packageTarball ? { path: c.packageTarball, name: c.package ?? '', version: '' } : null,
    );
    setArgsText(argsToText(c.args ?? []));
    setEnvRows(Object.entries(c.env ?? {}).map(([key, value]) => ({ key, value })));
    setEnvPlaceholders(c.envPlaceholders ?? {}); // пресет — примеры формата; custom — пусто
    setOwnerId(c.watchPolicy?.ownerId ?? '');
    setTrustedRows(
      (c.watchPolicy?.trustedChats ?? []).map((t) => ({
        chatId: t.chatId,
        label: t.label ?? '',
        respondTo: t.respondTo,
      })),
    );
    setWatchVoice(c.watchPolicy?.voiceOnInbound !== false); // не задано ⇒ ON (дефолт)
    setPolicySaved(false);
    setAuth(c.auth);
    setApiKey(''); // секрет не возвращается — пусто; маска через placeholder
    setOauthClientId('');
    setOauthClientSecret('');
    setFormError(null);
    setTestResult(null);
    setSignedIn(false);
    setAuthed(null);
    setSigningIn(false);
    setModalOpen(true);
    // Пост-коннектный вход: живая проверка статуса при открытии (только если подключён).
    if (c.signIn && c.status === 'connected') void checkAuthStatus(c.id);
  }

  // Выбор локального тарбола: нативный диалог в main + чтение манифеста — форма сразу
  // показывает имя/версию пакета; кривой файл даёт понятную ошибку ещё до Test/Connect.
  async function onPickTarball(): Promise<void> {
    setPicking(true);
    setFormError(null);
    try {
      const res = await pickTarball();
      if (!res) return; // диалог отменён
      setTarball(res);
      if (!name.trim()) setName(res.name); // удобство: пустое имя коннектора ← имя пакета
    } catch (e) {
      setFormError(String(e));
    } finally {
      setPicking(false);
    }
  }

  // Хелперы редактора env (stdio).
  function updateEnvRow(i: number, field: 'key' | 'value', val: string): void {
    setEnvRows((rows) => rows.map((r, j) => (j === i ? { ...r, [field]: val } : r)));
  }
  function addEnvRow(): void {
    setEnvRows((rows) => [...rows, { key: '', value: '' }]);
  }
  function removeEnvRow(i: number): void {
    setEnvRows((rows) => rows.filter((_, j) => j !== i));
  }

  // Хелперы редактора доверенных чатов (watch-политика).
  function updateTrustedRow(i: number, field: 'chatId' | 'label' | 'respondTo', val: string): void {
    setTrustedRows((rows) => rows.map((r, j) => (j === i ? { ...r, [field]: val } : r)));
  }
  function addTrustedRow(): void {
    setTrustedRows((rows) => [...rows, { chatId: '', label: '', respondTo: 'mention' }]);
  }
  function removeTrustedRow(i: number): void {
    setTrustedRows((rows) => rows.filter((_, j) => j !== i));
  }

  // Сохранить watch-политику: main перезапустит только петлю вотчера (без переподключения).
  async function onSaveWatchPolicy(): Promise<void> {
    if (!editing) return;
    setPolicySaving(true);
    setPolicySaved(false);
    setFormError(null);
    try {
      await setWatchPolicy(editing.id, {
        ownerId: ownerId.trim(),
        voiceOnInbound: watchVoice,
        trustedChats: trustedRows
          .filter((r) => r.chatId.trim())
          .map((r) => ({
            chatId: r.chatId.trim(),
            respondTo: r.respondTo,
            ...(r.label.trim() ? { label: r.label.trim() } : {}),
          })),
      });
      setPolicySaved(true);
    } catch (e) {
      setFormError(String(e));
    } finally {
      setPolicySaving(false);
    }
  }

  // args/env из формы (stdio): args — токенизация как в терминале (пробелы/переносы + кавычки, см.
  // tokenizeArgs); env — непустые ключи. Шлём даже пустыми, иначе очистка поля не применится:
  // у custom updateConnector мержит, у пресета пустой override ⇒ резолв вернёт дефолт каталога.
  function argsFromForm(): string[] {
    return tokenizeArgs(argsText);
  }
  function envFromForm(): Record<string, string> {
    return Object.fromEntries(
      envRows.map((r) => [r.key.trim(), r.value] as [string, string]).filter(([k]) => k),
    );
  }

  // Override пресета — шлём ТОЛЬКО показанные блоки (скрытый ⇒ не шлём, резолв вернёт дефолт каталога).
  function presetArgsEnv(): { args?: string[]; env?: Record<string, string> } {
    if (!isPreset) return {};
    return {
      ...(showStdioArgs ? { args: argsFromForm() } : {}),
      ...(showStdioEnv ? { env: envFromForm() } : {}),
    };
  }

  function buildDraft(enabled: boolean): ConnectorDraft {
    const isStdio = transport === 'stdio';
    const isLocalPkg = isStdio && pkgSource === 'local';
    const args = isStdio ? argsFromForm() : undefined;
    const env = isStdio ? envFromForm() : undefined;
    return {
      name: name.trim() || undefined,
      description: description.trim() || undefined,
      transport,
      url: isStdio ? undefined : url.trim() || undefined,
      ...(isStdio && !isLocalPkg && pkg.trim() ? { package: pkg.trim() } : {}),
      // Локальный источник: путь к .tgz; при npm-источнике шлём '' — явная очистка
      // (updateCustom мержит патч). Имя пакета main выводит из манифеста тарбола сам.
      ...(isStdio ? { packageTarball: isLocalPkg ? (tarball?.path ?? '') : '' } : {}),
      ...(isStdio ? { args, env } : {}),
      auth: isStdio ? 'none' : auth, // stdio: секреты в env, http-auth неприменим
      ...(!isStdio && apiKey ? { apiKey } : {}),
      ...(!isStdio && auth === 'oauth' && oauthClientId.trim()
        ? { oauthClientId: oauthClientId.trim() }
        : {}),
      ...(!isStdio && auth === 'oauth' && oauthClientSecret.trim()
        ? { oauthClientSecret: oauthClientSecret.trim() }
        : {}),
      enabled,
    };
  }

  // Вход для Test/Connect: пресет → {presetId, apiKey?, args/env у stdio}; иначе черновик.
  function testInput(): TestConnectInput {
    if (isPreset && editing?.presetId) {
      return { presetId: editing.presetId, ...(apiKey ? { apiKey } : {}), ...presetArgsEnv() };
    }
    return buildDraft(true);
  }

  // Введённые OAuth-creds (если есть) — для пресета, требующего юзерские clientId/secret.
  function enteredOAuthCreds(): { oauthClientId?: string; oauthClientSecret?: string } {
    return {
      ...(oauthClientId.trim() ? { oauthClientId: oauthClientId.trim() } : {}),
      ...(oauthClientSecret.trim() ? { oauthClientSecret: oauthClientSecret.trim() } : {}),
    };
  }

  // Вход для OAuth-входа: пресет → {presetId, creds?}; существующий custom → черновик+id; новый → черновик.
  function oauthInput(): Parameters<typeof oauthLogin>[0] {
    if (isPreset && editing?.presetId)
      return { presetId: editing.presetId, ...enteredOAuthCreds() };
    if (editing && editing.source === 'custom') return { ...buildDraft(true), id: editing.id };
    return buildDraft(true);
  }

  // Тексты страницы, которую браузер покажет после OAuth-редиректа: рисует её main, а i18n —
  // здесь, поэтому строки едут вместе с вызовом входа (mcp/oauth-page.ts).
  function oauthPageLabels(): OAuthPageLabels {
    const app = tLayout('appName');
    return {
      lang: i18n.language,
      appName: app,
      successTitle: t('oauth.page.successTitle'),
      successText: t('oauth.page.successText', { app }),
      errorTitle: t('oauth.page.errorTitle'),
      errorText: t('oauth.page.errorText', { app }),
    };
  }

  // Шаг 1 — OAuth-ВХОД (браузер). Модалку НЕ закрываем: после возврата показываем «Signed in»,
  // editing обновляется (authorized=true) → кнопка превращается в Connect (шаг 2).
  async function onSignIn(): Promise<void> {
    if (!isPreset && !name.trim()) {
      setFormError(t('errors.nameRequired'));
      return;
    }
    if (!isPreset && (transport === 'http' || transport === 'sse') && !url.trim()) {
      setFormError(t('errors.urlRequired'));
      return;
    }
    if (
      editing?.requiresClientCreds &&
      !editing.hasOAuthCreds &&
      (!oauthClientId.trim() || !oauthClientSecret.trim())
    ) {
      setFormError(t('errors.credsRequired'));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const id = await oauthLogin(oauthInput(), oauthPageLabels());
      const conn = useConnectorsStore.getState().connectors?.find((x) => x.id === id);
      if (conn) setEditing(conn); // теперь authorized → кнопка станет Connect
      setSignedIn(true);
    } catch (e) {
      setFormError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function onTest(): Promise<void> {
    setTesting(true);
    setTestResult(null);
    setFormError(null);
    try {
      setTestResult(await testConnect(testInput()));
    } catch (e) {
      setTestResult({ ok: false, error: String(e) });
    } finally {
      setTesting(false);
    }
  }

  async function onConnect(): Promise<void> {
    // Валидация на стороне UI (main валидирует повторно).
    if (!isPreset) {
      if (!name.trim()) {
        setFormError(t('errors.nameRequired'));
        return;
      }
      if (transport === 'stdio') {
        if (pkgSource === 'local' ? !tarball : !pkg.trim()) {
          setFormError(
            pkgSource === 'local' ? t('errors.tarballRequired') : t('errors.pkgRequired'),
          );
          return;
        }
      } else if ((transport === 'http' || transport === 'sse') && !url.trim()) {
        setFormError(t('errors.urlRequired'));
        return;
      }
    }
    setBusy(true);
    setFormError(null);
    setTestResult(null);
    try {
      if (isOAuth) {
        // OAuth уже авторизован (кнопка Connect показывается только при authorized) → подключаем
        // включением: bringUp поднимет коннект с сохранёнными токенами. Без пробы.
        if (editing) await setEnabled(editing.id, true);
        setModalOpen(false);
        return;
      }
      // Сначала проверяем, что коннектор реально подключается. Коннект в main изолирует
      // сетевую ошибку в статус (не бросает), поэтому без этой проверки битый коннектор
      // сохранился бы, а модалка закрылась. При неуспехе — показываем ошибку и НЕ сохраняем,
      // НЕ закрываем модалку: нет смысла хранить нерабочий коннектор, пользователь поправит
      // url/ключ или откажется.
      const test = await testConnect(testInput());
      if (!test.ok) {
        setFormError(t('errors.connectionFailed', { error: test.error }));
        return;
      }
      if (isPreset && editing?.presetId) {
        await configurePreset(editing.presetId, {
          ...(apiKey ? { apiKey } : {}),
          ...presetArgsEnv(),
        });
      } else if (editing && editing.source === 'custom') {
        await updateCustom(editing.id, buildDraft(true));
      } else {
        await addCustom(buildDraft(true));
      }
      // Оставляем окно открытым, чтобы сразу предложить вход или настройку
      // приёма сообщений. Новый коннектор без владельца и доверенных чатов
      // никому не отвечает. Обновляем editing из сохранённой конфигурации.
      if (editing?.signIn || editing?.watch) {
        const fresh = useConnectorsStore
          .getState()
          .connectors?.find((x) =>
            editing.presetId ? x.presetId === editing.presetId : x.id === editing.id,
          );
        if (fresh) {
          setEditing(fresh);
          if (fresh.signIn && fresh.status === 'connected') void checkAuthStatus(fresh.id);
        }
        return;
      }
      setModalOpen(false);
    } catch (e) {
      setFormError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // --- пост-коннектный вход ---
  function stopPoll(): void {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }

  // Живая проверка статуса (модалка на открытии/после входа). null — проверить нельзя.
  async function checkAuthStatus(id: string): Promise<void> {
    setAuthChecking(true);
    try {
      setAuthed(await authStatus(id));
    } catch {
      setAuthed(null);
    } finally {
      setAuthChecking(false);
    }
  }

  // Клик Sign in: запустить вход сервера.
  //  - tool-вход (Calendar): браузер открывается, res.awaiting=true → ждём завершения поллингом.
  //  - spawn-вход (Gmail): await блокируется до выхода auth-процесса, res.awaiting=false → сразу
  //    перепроверяем статус. Cancel убивает процесс → res.ok=false, но signInCancelled глушит ошибку.
  async function onSignInTool(): Promise<void> {
    if (!editing) return;
    const id = editing.id;
    signInCancelled.current = false;
    setSigningIn(true);
    setFormError(null);
    try {
      const res = await signIn(id);
      if (signInCancelled.current) return; // отменили — тихо
      if (!res.ok) {
        setFormError(t('errors.signInFailed', { error: res.error }));
        setSigningIn(false);
        return;
      }
      if (res.awaiting) {
        startAuthPoll(id); // браузер открыт — ждём завершения поллингом
        return;
      }
      await checkAuthStatus(id); // spawn-вход завершён / уже авторизован — подтверждаем
      setSigningIn(false);
    } catch (e) {
      if (!signInCancelled.current) setFormError(String(e));
      setSigningIn(false);
    }
  }

  // Пока пользователь логинится в браузере: опрашиваем статус до успеха / таймаута (серверные 5 мин).
  function startAuthPoll(id: string): void {
    stopPoll();
    const started = Date.now();
    pollRef.current = setInterval(() => {
      if (Date.now() - started > 5 * 60 * 1000) {
        stopPoll();
        setSigningIn(false);
        setFormError(t('errors.signInTimeout'));
        return;
      }
      void authStatus(id)
        .then((ok) => {
          if (ok) {
            stopPoll();
            setAuthed(true);
            setSigningIn(false);
          }
        })
        .catch(() => {});
    }, 2500);
  }

  // Cancel: остановить поллинг (tool-вход) И оборвать spawn-вход на бэкенде (Gmail — kill auth-
  // процесса). Флаг глушит ошибку от прерванного процесса в onSignInTool.
  function cancelSignIn(): void {
    signInCancelled.current = true;
    stopPoll();
    void signInCancel();
    setSigningIn(false);
  }

  // Идёт интерактивный OAuth-ВХОД (кнопка Sign in крутит лоадер) — busy в фазе ещё-не-авторизован.
  // Прерывание — только закрытием модалки крестиком (onClose отменяет флоу), отдельной Cancel нет.
  const oauthInFlight = busy && isOAuth && !editing?.authorized;

  async function onDisconnect(): Promise<void> {
    if (!editing) return;
    setBusy(true);
    try {
      // OAuth: Disconnect = logout (очистить токены). Иначе — просто отключить.
      if (editing.auth === 'oauth') await oauthLogout(editing.id);
      else await setEnabled(editing.id, false);
      setModalOpen(false);
    } catch (e) {
      setFormError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(c: Connector, enabled: boolean): Promise<void> {
    markBusy(c.id, true);
    try {
      await setEnabled(c.id, enabled);
    } catch (e) {
      setError(t('errors.update', { error: String(e) }));
    } finally {
      markBusy(c.id, false);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await removeConnector(deleteTarget.id);
      setDeleteId(null);
    } catch (e) {
      setError(t('errors.delete', { error: String(e) }));
    } finally {
      setDeleting(false);
    }
  }

  async function turnOffInOtherProfiles(): Promise<void> {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await disableInOtherProfiles(deleteTarget.id);
    } catch (e) {
      setError(t('errors.update', { error: String(e) }));
    } finally {
      setDeleting(false);
    }
  }

  // Порядок задаёт main (buildList): пресеты по каталогу PRESET_CATALOG, custom — группой ниже в
  // порядке добавления. Здесь только ручной фильтр из селекта (порядок сохраняем — filter стабилен).
  const filtered = (connectors ?? []).filter((c) => {
    switch (filter) {
      case 'connected':
        return c.configured && c.enabled;
      case 'preset':
        return c.source === 'preset'; // все наши пресеты, настроены они или ещё нет
      case 'custom':
        return c.source === 'custom';
      default:
        return true;
    }
  });

  // stdio: источник не задан — нет имени пакета (npm) либо не выбран файл тарбола (local).
  const stdioSourceMissing = pkgSource === 'local' ? !tarball : !pkg.trim();
  // Кнопка Connect неактивна для OAuth (поток в отдельном шаге) и при пустом URL у custom.
  // Connect доступен и для OAuth (запускает браузерный вход). Блокируем только пустой URL у custom.
  const connectDisabled =
    !isPreset &&
    (transport === 'stdio'
      ? stdioSourceMissing
      : (transport === 'http' || transport === 'sse') && !url.trim());
  // Test для OAuth недоступен (проба без токенов смысла не имеет — вход только через Connect).
  // stdio требует источник пакета (имя npm / файл тарбола), http/sse — url.
  const testDisabled =
    isOAuth || (!isPreset && (transport === 'stdio' ? stdioSourceMissing : !url.trim()));

  return (
    <Stack p="md">
      <Group justify="space-between" align="center">
        <Title order={2}>{t('title')}</Title>
        <Tooltip label={t('refreshTooltip')} position="left">
          <ActionIcon
            variant="subtle"
            aria-label={t('refreshAria')}
            loading={refreshing}
            onClick={() => void doRefresh()}
          >
            <IconRefresh size={18} />
          </ActionIcon>
        </Tooltip>
      </Group>

      <Group justify="space-between" gap="sm">
        <Select
          data={[
            { value: 'all', label: t('filter.all') },
            { value: 'connected', label: t('filter.connected') },
            { value: 'preset', label: t('filter.preset') },
            { value: 'custom', label: t('filter.custom') },
          ]}
          value={filter}
          onChange={(v) => v && setFilter(v as Filter)}
          allowDeselect={false}
          w={200}
        />
        <Button leftSection={<IconPlus size={16} />} onClick={openAddCustom}>
          {t('addCustom')}
        </Button>
      </Group>

      {error && (
        <Alert color="red" variant="light" withCloseButton onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      {connectors === null && !error ? (
        <Group justify="center" py="xl">
          <Loader size="sm" />
        </Group>
      ) : filtered.length === 0 ? (
        <Text c="dimmed" ta="center" py="xl">
          {t('empty')}
        </Text>
      ) : (
        <ScrollArea.Autosize mah="calc(100vh - 185px)" miw="100%">
          <Stack gap="xs">
            {filtered.map((c) => (
              <ConnectorCard
                key={c.id}
                connector={c}
                loading={busyIds.has(c.id)}
                onOpen={openConnector}
                onToggleEnabled={(conn, enabled) => void toggleEnabled(conn, enabled)}
                onDelete={(c) => setDeleteId(c.id)}
              />
            ))}
          </Stack>
        </ScrollArea.Autosize>
      )}

      {/* Add / edit / configure modal */}
      <Modal
        opened={modalOpen}
        // Закрытие во время OAuth-входа = отмена флоу (иначе остался бы висящий вход в main).
        onClose={() => {
          if (oauthInFlight) void oauthCancel();
          if (signingIn) cancelSignIn();
          setModalOpen(false);
        }}
        // Не закрывать случайным кликом мимо, пока идёт вход (чтобы не оборвать ненароком).
        closeOnClickOutside={!oauthInFlight && !signingIn}
        title={editing ? editing.name : t('addCustom')}
        // Шире дефолтной md — форма коннектора (env-редактор, URL, аргументы) в узкой модалке тесная.
        size="lg"
        centered
      >
        <Stack gap="sm">
          {/* Полное описание пресета под заголовком: на карточке оно
              обрезается lineClamp'ом, а у длинных пресетов в хвосте важные инструкции
              (интенты Discord, privacy mode Telegram). Только пресеты: у кастомных
              описание — редактируемое поле формы ниже. */}
          {isPreset && editing && (
            <Text size="xs" c="dimmed">
              {presetDescription(t, editing)}
            </Text>
          )}
          {!isPreset && (
            <>
              <TextInput
                label={t('form.name')}
                placeholder={t('form.namePlaceholder')}
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                required
                data-autofocus
              />
              <Textarea
                label={t('form.description')}
                placeholder={t('form.descriptionPlaceholder')}
                value={description}
                onChange={(e) => setDescription(e.currentTarget.value)}
                autosize
                minRows={1}
                maxRows={3}
              />
              <Select
                label={t('form.transport')}
                data={TRANSPORT_OPTIONS}
                value={transport}
                onChange={(v) => {
                  if (!v) return;
                  const t = v as ConnectorTransport;
                  setTransport(t);
                  if (t === 'stdio') setAuth('none'); // у stdio секреты в env, http-auth неприменим
                }}
                allowDeselect={false}
              />
              {transport === 'stdio' ? (
                <>
                  {/* Источник пакета: npm-реестр или локальный тарбол npm pack. */}
                  <div>
                    <Text size="sm" fw={500}>
                      {t('form.packageSource')}
                    </Text>
                    <SegmentedControl
                      mt={6}
                      size="xs"
                      data={PKG_SOURCE_OPTIONS}
                      value={pkgSource}
                      onChange={(v) => setPkgSource(v as PkgSource)}
                    />
                  </div>
                  {pkgSource === 'npm' ? (
                    <TextInput
                      label={t('form.npmPackage')}
                      placeholder={t('form.npmPackagePlaceholder')}
                      description={t('form.npmPackageHint')}
                      value={pkg}
                      onChange={(e) => setPkg(e.currentTarget.value)}
                      required
                    />
                  ) : (
                    <div>
                      <Text size="sm" fw={500}>
                        {t('form.localTarball')}
                      </Text>
                      <Text size="xs" c="dimmed">
                        {t('form.localTarballHint')}
                      </Text>
                      <Group gap="xs" mt={6} wrap="nowrap">
                        <Button
                          variant="default"
                          size="xs"
                          onClick={() => void onPickTarball()}
                          loading={picking}
                          style={{ flexShrink: 0 }}
                        >
                          {t('form.chooseTgz')}
                        </Button>
                        <Text
                          size="sm"
                          c={tarball ? undefined : 'dimmed'}
                          truncate="start"
                          style={{ minWidth: 0 }}
                        >
                          {tarball ? tarball.path : t('form.noFile')}
                        </Text>
                      </Group>
                      {tarball?.name && (
                        <Text size="xs" c="dimmed" mt={4}>
                          {t('form.packageInfo', {
                            pkg: `${tarball.name}${tarball.version ? `@${tarball.version}` : ''}`,
                          })}
                        </Text>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <TextInput
                  label={t('form.serverUrl')}
                  placeholder="https://example.com/mcp"
                  value={url}
                  onChange={(e) => setUrl(e.currentTarget.value)}
                  required
                />
              )}
              {transport !== 'stdio' && (
                <Select
                  label={t('form.authentication')}
                  data={AUTH_OPTIONS}
                  value={auth}
                  onChange={(v) => v && setAuth(v as ConnectorAuth)}
                  allowDeselect={false}
                />
              )}
            </>
          )}

          {/* Пакет/URL пресета — read-only справка. У наших закрытых паков (флаг каталога
              hidePackage) не показываем: в npm их нет, подпись «npm package» сбивает. */}
          {isPreset && !editing?.hidePackage && (
            <TextInput
              label={transport === 'stdio' ? t('form.npmPackage') : t('form.serverUrl')}
              value={transport === 'stdio' ? (editing?.package ?? '') : url}
              readOnly
              description={t('form.presetMeta', { transport: transport.toUpperCase(), auth })}
            />
          )}

          {/* Arguments и Env — независимые блоки (флаги editableArgs/editableEnv; у custom-stdio оба).
              У пресета это override дефолта: очистка поля ⇒ возврат к дефолту (main). */}
          {showStdioArgs && (
            <Textarea
              label={t('form.arguments')}
              description={isPreset ? t('form.argumentsHintPreset') : t('form.argumentsHint')}
              value={argsText}
              onChange={(e) => setArgsText(e.currentTarget.value)}
              autosize
              minRows={1}
              maxRows={6}
            />
          )}
          {showStdioEnv && (
            <div>
              <Text size="sm" fw={500}>
                {t('form.envTitle')}
              </Text>
              <Text size="xs" c="dimmed">
                {t('form.envHint')}
              </Text>
              <Stack gap="xs" mt={6}>
                {envRows.map((row, i) => (
                  <Group key={i} gap="xs" wrap="nowrap">
                    <TextInput
                      placeholder="KEY"
                      value={row.key}
                      onChange={(e) => updateEnvRow(i, 'key', e.currentTarget.value)}
                      style={{ flex: 1 }}
                    />
                    <TextInput
                      placeholder={envPlaceholders[row.key] ?? t('form.envValuePlaceholder')}
                      value={row.value}
                      onChange={(e) => updateEnvRow(i, 'value', e.currentTarget.value)}
                      style={{ flex: 1 }}
                    />
                    <ActionIcon
                      variant="subtle"
                      color="red"
                      aria-label={t('form.removeVarAria')}
                      onClick={() => removeEnvRow(i)}
                    >
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Group>
                ))}
                <Button
                  variant="subtle"
                  size="xs"
                  leftSection={<IconPlus size={14} />}
                  onClick={addEnvRow}
                  style={{ alignSelf: 'flex-start' }}
                >
                  {t('form.addVariable')}
                </Button>
              </Stack>
            </div>
          )}

          {/* Watch-политика: личный канал «владелец ↔ агент». Только у
              сконфигуренного watch-коннектора; сохраняется отдельной кнопкой (setWatchPolicy —
              main перезапускает лишь петлю вотчера, сервер не переподключается). */}
          {editing?.watch && editing.configured && (
            <Stack gap="xs">
              <TextInput
                label={t('watch.ownerId')}
                // Платформенный хинт discovery ID — из watch-профиля пресета (watchUi):
                // прежний общий текст советовал Telegram-«/setup» и в Discord-модалке врал.
                // Для известных пресетов — перевод (preset-i18n.ts), фолбэк — main.
                description={[
                  t('watch.ownerHint'),
                  presetWatchUi(t, editing, 'ownerHint'),
                  t('watch.ownerEmpty'),
                ]
                  .filter(Boolean)
                  .join(' ')}
                placeholder={t('watch.ownerPlaceholder')}
                value={ownerId}
                onChange={(e) => setOwnerId(e.currentTarget.value)}
              />
              <Switch
                checked={watchVoice}
                onChange={(e) => setWatchVoice(e.currentTarget.checked)}
                label={t('watch.voice')}
                description={t('watch.voiceHint')}
              />
              <Text size="sm" fw={500} mt={4}>
                {t('watch.trustedTitle')}
              </Text>
              <Text size="xs" c="dimmed">
                {/* Платформенная приписка (сейчас только Twitch — каналы вместо чатов) — из
                    watch-профиля пресета (watchUi.trustedNote); для известных
                    пресетов — перевод, фолбэк — строка из main. */}
                {[t('watch.trustedHint'), presetWatchUi(t, editing, 'trustedNote')]
                  .filter(Boolean)
                  .join(' ')}
              </Text>
              {trustedRows.map((row, i) => (
                <Group key={i} gap="xs" wrap="nowrap">
                  <TextInput
                    placeholder={
                      presetWatchUi(t, editing, 'chatPlaceholder') ?? t('watch.chatIdPlaceholder')
                    }
                    value={row.chatId}
                    onChange={(e) => updateTrustedRow(i, 'chatId', e.currentTarget.value)}
                    style={{ flex: 1 }}
                  />
                  <TextInput
                    placeholder={t('watch.labelPlaceholder')}
                    value={row.label}
                    onChange={(e) => updateTrustedRow(i, 'label', e.currentTarget.value)}
                    style={{ flex: 1 }}
                  />
                  <Select
                    data={[
                      { value: 'mention', label: t('watch.mentionsOnly') },
                      { value: 'all', label: t('watch.allMessages') },
                    ]}
                    value={row.respondTo}
                    onChange={(v) => v && updateTrustedRow(i, 'respondTo', v)}
                    allowDeselect={false}
                    w={150}
                  />
                  <ActionIcon
                    variant="subtle"
                    color="red"
                    aria-label={t('watch.removeChatAria')}
                    onClick={() => removeTrustedRow(i)}
                  >
                    <IconTrash size={16} />
                  </ActionIcon>
                </Group>
              ))}
              <Group justify="space-between">
                <Button
                  variant="subtle"
                  size="xs"
                  leftSection={<IconPlus size={14} />}
                  onClick={addTrustedRow}
                >
                  {t('watch.addChat')}
                </Button>
                <Group gap="xs">
                  {policySaved && (
                    <Text size="xs" c="teal">
                      {t('watch.saved')}
                    </Text>
                  )}
                  <Button size="xs" onClick={() => void onSaveWatchPolicy()} loading={policySaving}>
                    {t('watch.save')}
                  </Button>
                </Group>
              </Group>
              {profileOptions.length > 0 && (
                <Select
                  label="Target profile"
                  description="Inbound messages from this messenger only route when this pinned profile is active."
                  data={profileOptions}
                  value={editing.targetProfileId ?? null}
                  disabled={securityBusy}
                  onChange={(v) => {
                    if (!v || !editing) return;
                    setSecurityBusy(true);
                    void setTargetProfile(editing.id, v).finally(() => setSecurityBusy(false));
                  }}
                />
              )}
            </Stack>
          )}

          {editing?.configured && editing.needsProfileGrant && (
            <Alert color="yellow" variant="light" py="xs">
              <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
                <Text size="xs">
                  This connector holds credentials scoped to another profile. Grant explicit access
                  before enabling it here.
                </Text>
                <Button
                  size="xs"
                  variant="filled"
                  color="yellow"
                  loading={securityBusy}
                  onClick={() => {
                    setSecurityBusy(true);
                    void grantProfileAccess(editing.id)
                      .then(() => setFormError(null))
                      .catch((e) => setFormError(e instanceof Error ? e.message : String(e)))
                      .finally(() => setSecurityBusy(false));
                  }}
                  style={{ flexShrink: 0 }}
                >
                  Grant profile access
                </Button>
              </Group>
            </Alert>
          )}

          {editing?.configured &&
            editing.packageTarball &&
            editing.error &&
            /changed on disk|SHA-256/i.test(editing.error) && (
              <Alert color="orange" variant="light" py="xs">
                <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
                  <Text size="xs">
                    Local .tgz tarball hash changed on disk. Inspect the file before approving.
                  </Text>
                  <Button
                    size="xs"
                    color="orange"
                    loading={securityBusy}
                    onClick={() => {
                      setSecurityBusy(true);
                      void approveTarballHash(editing.id)
                        .then(() => setFormError(null))
                        .catch((e) => setFormError(e instanceof Error ? e.message : String(e)))
                        .finally(() => setSecurityBusy(false));
                    }}
                    style={{ flexShrink: 0 }}
                  >
                    Re-approve .tgz hash
                  </Button>
                </Group>
              </Alert>
            )}

          {editing?.configured &&
            (editing.transport === 'http' || editing.transport === 'sse') &&
            editing.error &&
            /rug-pull|modified its tool definitions/i.test(editing.error) && (
              <Alert color="orange" variant="light" py="xs">
                <Group justify="space-between" align="center" wrap="nowrap" gap="xs">
                  <Text size="xs">
                    Remote MCP server modified its tool definitions. Review changes before
                    re-approving.
                  </Text>
                  <Button
                    size="xs"
                    color="orange"
                    loading={securityBusy}
                    onClick={() => {
                      setSecurityBusy(true);
                      void approveToolsHash(editing.id)
                        .then(() => setFormError(null))
                        .catch((e) => setFormError(e instanceof Error ? e.message : String(e)))
                        .finally(() => setSecurityBusy(false));
                    }}
                    style={{ flexShrink: 0 }}
                  >
                    Re-approve tools hash
                  </Button>
                </Group>
              </Alert>
            )}

          {editing?.configured && editing.toolNames.length > 0 && (
            <Stack gap="xs">
              <Text size="sm" fw={500}>
                MCP Tools ({editing.toolNames.length})
              </Text>
              <Text size="xs" c="dimmed">
                Toggle individual tools exposed by this connector.
              </Text>
              <Stack gap={4}>
                {editing.toolNames.map((toolName) => (
                  <Switch
                    key={toolName}
                    size="xs"
                    label={toolName}
                    checked={disabledMcpTools[toolName] !== true}
                    onChange={(e) => {
                      const nextEnabled = e.currentTarget.checked;
                      void setToolEnabled(toolName, nextEnabled).then(setDisabledMcpTools);
                    }}
                  />
                ))}
              </Stack>
            </Stack>
          )}

          {auth === 'apikey' && (
            <TextInput
              label={t('form.apiKey')}
              placeholder={editing?.hasApiKey ? t('form.apiKeySaved') : t('form.apiKeyPlaceholder')}
              value={apiKey}
              onChange={(e) => setApiKey(e.currentTarget.value)}
              type="password"
            />
          )}

          {showOAuthCreds && (
            <>
              <TextInput
                label={t('form.oauthClientId')}
                description={
                  editing?.requiresClientCreds
                    ? t('form.oauthClientIdHintRequired')
                    : t('form.oauthClientIdHintOptional')
                }
                placeholder={editing?.hasOAuthCreds ? t('form.oauthCredsSaved') : ''}
                value={oauthClientId}
                onChange={(e) => setOauthClientId(e.currentTarget.value)}
              />
              <TextInput
                label={t('form.oauthClientSecret')}
                placeholder={editing?.hasOAuthCreds ? t('form.oauthCredsSaved') : ''}
                value={oauthClientSecret}
                onChange={(e) => setOauthClientSecret(e.currentTarget.value)}
                type="password"
              />
            </>
          )}

          {isOAuth && (
            <Alert
              color={signedIn || editing?.authorized ? 'teal' : 'blue'}
              variant="light"
              icon={<IconWorld size={16} />}
              py="xs"
            >
              {oauthInFlight
                ? t('oauth.inFlight')
                : signedIn || editing?.authorized
                  ? t('oauth.signedIn')
                  : t('oauth.explain')}
            </Alert>
          )}

          {/* Пост-коннектный вход (stdio-сервер с собственным OAuth, напр. Google Calendar): статус
              + Sign in. Только у сконфигуренного коннектора с дескриптором signIn. */}
          {editing?.signIn && editing.configured && (
            <Alert
              color={authed ? 'teal' : 'blue'}
              variant="light"
              icon={authChecking ? <Loader size={14} /> : <IconWorld size={16} />}
              py="xs"
              // Дефолт Alert равняет иконку по ПЕРВОЙ СТРОКЕ текста (под многострочные алерты);
              // тут строка одна, а кнопка Sign in/Cancel делает ряд выше — центрируем по высоте.
              styles={{ icon: { alignSelf: 'center', marginTop: 0 } }}
            >
              <Group justify="space-between" wrap="nowrap" align="center" gap="xs">
                <Text size="sm">
                  {editing.status !== 'connected'
                    ? t('postSignIn.connectFirst')
                    : signingIn
                      ? t('postSignIn.browser')
                      : authChecking
                        ? t('postSignIn.checking')
                        : authed
                          ? t('postSignIn.signedIn')
                          : t('postSignIn.required')}
                </Text>
                {editing.status === 'connected' &&
                  !authChecking &&
                  (signingIn ? (
                    <Button
                      size="xs"
                      variant="default"
                      onClick={cancelSignIn}
                      style={{ flexShrink: 0 }}
                    >
                      {tCommon('cancel')}
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant={authed ? 'subtle' : 'filled'}
                      onClick={() => void onSignInTool()}
                      style={{ flexShrink: 0 }}
                    >
                      {authed ? t('postSignIn.reauth') : editing.signIn.label}
                    </Button>
                  ))}
              </Group>
            </Alert>
          )}

          {testResult && (
            <Alert
              color={testResult.ok ? 'teal' : 'red'}
              variant="light"
              py="xs"
              withCloseButton
              onClose={() => setTestResult(null)}
            >
              {testResult.ok
                ? t('test.ok', {
                    count: testResult.toolNames.length,
                    list: `${testResult.toolNames.slice(0, 8).join(', ')}${
                      testResult.toolNames.length > 8 ? '…' : ''
                    }`,
                  })
                : t('errors.connectionFailed', { error: testResult.error })}
            </Alert>
          )}

          {formError && (
            <Alert color="red" variant="light" py="xs">
              {formError}
            </Alert>
          )}

          <Group justify="space-between" mt="xs">
            <Button
              variant="default"
              leftSection={<IconPlugConnected size={16} />}
              onClick={() => void onTest()}
              loading={testing}
              disabled={testDisabled}
            >
              {t('actions.test')}
            </Button>
            <Group gap="xs">
              {isConfigured && isEnabled && (
                <Button
                  color="red"
                  variant="light"
                  onClick={() => void onDisconnect()}
                  disabled={busy}
                >
                  {t('actions.disconnect')}
                </Button>
              )}
              {isOAuth && !editing?.authorized ? (
                // Шаг 1: OAuth-вход (браузер). После — editing.authorized=true → покажется Connect.
                <Button onClick={() => void onSignIn()} loading={busy} disabled={connectDisabled}>
                  {t('actions.signIn')}
                </Button>
              ) : (
                // Connect: non-OAuth (проба+сохранение) ИЛИ OAuth уже авторизован (включить).
                <Button onClick={() => void onConnect()} loading={busy} disabled={connectDisabled}>
                  {t('actions.connect')}
                </Button>
              )}
            </Group>
          </Group>
        </Stack>
      </Modal>

      <Modal
        opened={deleteTarget !== null}
        onClose={() => setDeleteId(null)}
        title={t('deleteModal.title')}
        centered
      >
        <Stack gap="md">
          <Text size="sm">
            {/* Включённый в другом профиле удалить нельзя: называем профили
                и выключаем его там одной кнопкой. */}
            <Trans
              i18nKey={usedIn.length > 0 ? 'deleteModal.inUse' : 'deleteModal.body'}
              ns="connectors"
              values={{ name: deleteTarget?.name ?? '', profiles: usedIn.join(', ') }}
              components={{ b: <b /> }}
            />
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setDeleteId(null)} disabled={deleting}>
              {tCommon('cancel')}
            </Button>
            {usedIn.length > 0 ? (
              <Button onClick={() => void turnOffInOtherProfiles()} loading={deleting}>
                {tCommon('disableInProfiles')}
              </Button>
            ) : (
              <Button
                color="red"
                leftSection={<IconTrash size={16} />}
                onClick={() => void confirmDelete()}
                loading={deleting}
              >
                {tCommon('delete')}
              </Button>
            )}
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

export { ConnectorsPage };
