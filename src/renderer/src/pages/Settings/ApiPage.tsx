import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Checkbox,
  Code,
  CopyButton,
  Divider,
  Group,
  NumberInput,
  ScrollArea,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { IconCheck, IconCopy, IconRefresh } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

// Таб API раздела Settings: opt-in HTTP-вход к агенту
// (POST /v1/message). Паттерн — страничное состояние (как wake word в VoicePage): рантайму
// renderer значения не нужны, вся логика в main; каждый мутатор возвращает полный снимок
// со статусом сервера — стейт всегда свежий без подписок. Тексты — i18n-неймспейс
// `settings` (ветка api.*), общие — `common`.

type ApiServerState = Awaited<ReturnType<typeof window.electronSettings.getApiServer>>;

// Example snippet uses a placeholder token — NEVER writes the live Bearer token to the clipboard.
function exampleRequest(port: number): string {
  return [
    `curl -X POST http://127.0.0.1:${port}/v1/message \\`,
    `  -H "Authorization: Bearer <YOUR_API_TOKEN>" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"message": "Hello!"}'`,
  ].join('\n');
}

function SettingsApiPage(): React.JSX.Element {
  const { t } = useTranslation('settings');
  const { t: tCommon } = useTranslation('common');

  const [state, setState] = useState<ApiServerState | null>(null);
  // Черновик порта — commit по blur/Enter (как имя wake word); невалидный откатывается.
  const [portDraft, setPortDraft] = useState<string | number>('');
  const [profiles, setProfiles] = useState<{ value: string; label: string }[]>([]);
  const [allowlistDraft, setAllowlistDraft] = useState('');
  const [webhookSecretDraft, setWebhookSecretDraft] = useState('');

  useEffect(() => {
    void window.electronSettings.getApiServer().then((s) => {
      setState(s);
      setPortDraft(s.port);
      setAllowlistDraft((s.webhookAllowlist ?? []).join('\n'));
    });
    void window.electronProfiles.list().then((list) => {
      setProfiles(list.map((p) => ({ value: p.id, label: p.name })));
    });
  }, []);

  const apply = async (
    patch: Parameters<typeof window.electronSettings.setApiServer>[0],
  ): Promise<void> => {
    const next = await window.electronSettings.setApiServer(patch);
    setState(next);
    setPortDraft(next.port);
    setAllowlistDraft((next.webhookAllowlist ?? []).join('\n'));
  };

  const handleSaveAllowlist = async (): Promise<void> => {
    const list = allowlistDraft
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    await apply({ webhookAllowlist: list });
  };

  const handleSaveWebhookSecret = async (): Promise<void> => {
    await apply({ webhookSecret: webhookSecretDraft.trim() });
    setWebhookSecretDraft('');
  };

  const handleScopeToggle = async (
    key: keyof ApiServerState['scopes'],
    checked: boolean,
  ): Promise<void> => {
    if (!state) return;
    await apply({ scopes: { ...state.scopes, [key]: checked } });
  };

  const handlePortCommit = async (): Promise<void> => {
    if (!state) return;
    const port = typeof portDraft === 'number' ? portDraft : parseInt(String(portDraft), 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setPortDraft(state.port); // невалидный черновик — откат (границу держит и main)
      return;
    }
    if (port === state.port) return;
    await apply({ port });
  };

  const example = exampleRequest(state?.port ?? 4820);

  const status = state?.status;
  const statusColor = status?.running ? 'green' : status?.error ? 'red' : 'gray';
  const statusLabel = status?.running
    ? t('api.status.running')
    : status?.error
      ? t('api.status.error')
      : t('api.status.stopped');

  return (
    <ScrollArea h="calc(100dvh - 187px)">
      <Stack gap="md" style={{ isolation: 'isolate' }}>
        <Group justify="space-between" align="center">
          <Title order={4}>{t('api.title')}</Title>
          {state && (
            <Badge variant="light" color={statusColor}>
              {statusLabel}
            </Badge>
          )}
        </Group>
        <Divider my="0" />

        <Switch
          checked={state?.enabled ?? false}
          disabled={!state}
          onChange={(e) => void apply({ enabled: e.currentTarget.checked })}
          label={t('api.enable.label')}
          description={t('api.enable.description')}
        />
        {status?.error && (
          <Text size="xs" c="red">
            {t('api.startError', { error: status.error })}
          </Text>
        )}

        <Stack gap="xs" style={{ opacity: state?.enabled ? 1 : 0.5 }}>
          <Text size="sm" fw={500}>
            {t('api.portLabel')}
          </Text>
          <NumberInput
            maw={160}
            min={1024}
            max={65535}
            allowDecimal={false}
            value={portDraft}
            disabled={!state}
            onChange={setPortDraft}
            onBlur={() => void handlePortCommit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
          <Text size="xs" c="dimmed">
            <Trans
              i18nKey="api.endpointHint"
              ns="settings"
              values={{ port: state?.port ?? '…' }}
              components={{ code: <Code /> }}
            />
          </Text>
        </Stack>

        <Switch
          checked={false}
          disabled
          onChange={() => undefined}
          label={t('api.lan.label')}
          description="Disabled for security: the Local HTTP API binds strictly to 127.0.0.1. Use a TLS reverse proxy or SSH tunnel for remote access."
        />
        <Text size="xs" c="dimmed">
          {t('api.lanWarning')}
        </Text>

        <Stack gap="xs">
          <Select
            label="Pinned target profile"
            description="API requests are routed strictly to this profile and never follow active window switches."
            maw={320}
            data={profiles}
            value={state?.profileId || null}
            disabled={!state || profiles.length === 0}
            onChange={(v) => {
              if (v) void apply({ profileId: v });
            }}
          />
        </Stack>

        <Stack gap="xs">
          <Text size="sm" fw={500}>
            Token capability scopes
          </Text>
          <Text size="xs" c="dimmed">
            Least-privilege by default: enable only the capabilities external API callers need.
          </Text>
          <Stack gap={6}>
            <Checkbox
              label="Allow tools (external session allowlist)"
              checked={state?.scopes.allowTools ?? false}
              disabled={!state}
              onChange={(e) => void handleScopeToggle('allowTools', e.currentTarget.checked)}
            />
            <Checkbox
              label="Allow send_file back to API caller"
              checked={state?.scopes.allowSendFile ?? false}
              disabled={!state || !state.scopes.allowTools}
              onChange={(e) => void handleScopeToggle('allowSendFile', e.currentTarget.checked)}
            />
            <Checkbox
              label="Allow save_attachment"
              checked={state?.scopes.allowSaveAttachment ?? false}
              disabled={!state || !state.scopes.allowTools}
              onChange={(e) =>
                void handleScopeToggle('allowSaveAttachment', e.currentTarget.checked)
              }
            />
            <Checkbox
              label="Allow attachments on incoming API requests"
              checked={state?.scopes.allowAttachments ?? false}
              disabled={!state}
              onChange={(e) => void handleScopeToggle('allowAttachments', e.currentTarget.checked)}
            />
            <Checkbox
              label="Allow desktop voice playback (voice: true)"
              checked={state?.scopes.allowVoice ?? false}
              disabled={!state}
              onChange={(e) => void handleScopeToggle('allowVoice', e.currentTarget.checked)}
            />
            <Checkbox
              label="Allow session reset commands (/new)"
              checked={state?.scopes.allowResetSession ?? false}
              disabled={!state}
              onChange={(e) => void handleScopeToggle('allowResetSession', e.currentTarget.checked)}
            />
          </Stack>
        </Stack>

        <Stack gap="xs">
          <Textarea
            label="Allowed webhook domains / URL prefixes"
            description="One entry per line (e.g. hooks.example.com or https://hooks.example.com/uvi). Empty disables all per-request webhooks."
            maw={480}
            minRows={2}
            autosize
            value={allowlistDraft}
            disabled={!state}
            onChange={(e) => setAllowlistDraft(e.currentTarget.value)}
            placeholder="hooks.example.com"
          />
          <Group gap="xs">
            <Button
              size="xs"
              variant="default"
              disabled={!state}
              onClick={() => void handleSaveAllowlist()}
            >
              Save webhook allowlist
            </Button>
          </Group>
        </Stack>

        <Stack gap="xs">
          <Group gap="xs" align="center">
            <Text size="sm" fw={500}>
              Webhook HMAC-SHA256 signing secret
            </Text>
            {state?.hasWebhookSecret && (
              <Badge size="xs" color="teal" variant="light">
                Configured
              </Badge>
            )}
          </Group>
          <Group gap="xs" align="center">
            <TextInput
              style={{ flex: 1 }}
              maw={360}
              type="password"
              value={webhookSecretDraft}
              disabled={!state}
              onChange={(e) => setWebhookSecretDraft(e.currentTarget.value)}
              placeholder={
                state?.hasWebhookSecret
                  ? 'Enter new secret to replace'
                  : 'Optional secret for X-Uvi-Signature-256'
              }
            />
            <Button
              size="xs"
              variant="default"
              disabled={!state || !webhookSecretDraft.trim()}
              onClick={() => void handleSaveWebhookSecret()}
            >
              Save secret
            </Button>
            {state?.hasWebhookSecret && (
              <Button
                size="xs"
                variant="subtle"
                color="red"
                disabled={!state}
                onClick={() => void apply({ webhookSecret: '' })}
              >
                Clear
              </Button>
            )}
          </Group>
        </Stack>

        <Stack gap="xs" style={{ opacity: state?.token ? 1 : 0.5 }}>
          <Text size="sm" fw={500}>
            {t('api.tokenLabel')}
          </Text>
          <Group gap="xs" align="center">
            <TextInput
              style={{ flex: 1 }}
              maw={480}
              type="password"
              readOnly
              value={state?.token ?? ''}
              placeholder={t('api.tokenPlaceholder')}
            />
            <CopyButton value={state?.token ?? ''}>
              {({ copied, copy }) => (
                <Tooltip label={copied ? tCommon('copied') : t('api.copyToken')} withArrow>
                  <ActionIcon
                    variant="default"
                    size="lg"
                    aria-label={t('api.copyToken')}
                    onClick={copy}
                    disabled={!state?.token}
                  >
                    {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
                  </ActionIcon>
                </Tooltip>
              )}
            </CopyButton>
            <Button
              variant="default"
              leftSection={<IconRefresh size={16} />}
              disabled={!state?.token}
              onClick={() => void window.electronSettings.regenerateApiServerToken().then(setState)}
            >
              {t('api.regenerate')}
            </Button>
          </Group>
        </Stack>

        {/* В примере только message и voice.
            Кнопка копирования — поверх правого верхнего угла; вне скролла блока, поэтому при
            горизонтальной прокрутке длинной строки токена остаётся на месте. */}
        <Stack gap="xs" style={{ opacity: state?.enabled ? 1 : 0.5 }}>
          <Text size="sm" fw={500}>
            {t('api.exampleLabel')}
          </Text>
          <Box pos="relative">
            {/* Бордер — как у инпутов (gray-4 / dark-4). ⚠️ Не --mantine-color-default-border:
                в тёмной схеме он прозрачный (кнопки default без рамки, theme.ts). */}
            <Code
              block
              style={{
                border:
                  '1px solid light-dark(var(--mantine-color-gray-4), var(--mantine-color-dark-4))',
              }}
            >
              {example}
            </Code>
            <CopyButton value={example}>
              {({ copied, copy }) => (
                <Tooltip label={copied ? tCommon('copied') : t('api.copyExample')} withArrow>
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size="sm"
                    pos="absolute"
                    // Отступ = паддинг блока (spacing-xs): кнопка sm встаёт вровень с первой строкой.
                    top="var(--mantine-spacing-xs)"
                    right="var(--mantine-spacing-xs)"
                    aria-label={t('api.copyExample')}
                    onClick={copy}
                  >
                    {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                  </ActionIcon>
                </Tooltip>
              )}
            </CopyButton>
          </Box>
        </Stack>
      </Stack>
    </ScrollArea>
  );
}

export { SettingsApiPage };
