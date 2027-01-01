import { Button, Divider, Group, Stack, Switch, Text, TextInput, Title } from '@mantine/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

type BackgroundPrivacyState = Awaited<
  ReturnType<typeof window.electronSettings.getBackgroundPrivacy>
>;

function SettingsPrivacyPage(): React.JSX.Element {
  const { t } = useTranslation('settings');

  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [bg, setBg] = useState<BackgroundPrivacyState | null>(null);
  const [pttDraft, setPttDraft] = useState('');
  const [pttSaved, setPttSaved] = useState(false);

  useEffect(() => {
    void window.electronSettings.getAnalyticsEnabled().then(setEnabled);
    void window.electronSettings.getBackgroundPrivacy().then((s) => {
      setBg(s);
      setPttDraft(s.globalPttHotkey);
    });
  }, []);

  const updateBg = async (
    patch: Parameters<typeof window.electronSettings.setBackgroundPrivacy>[0],
  ): Promise<BackgroundPrivacyState> => {
    const next = await window.electronSettings.setBackgroundPrivacy(patch);
    setBg(next);
    setPttDraft(next.globalPttHotkey);
    return next;
  };

  const savePtt = async (): Promise<void> => {
    setPttSaved(false);
    const next = await updateBg({ globalPttHotkey: pttDraft.trim() });
    if (next.pttRegistered && !next.pttHotkeyError) {
      setPttSaved(true);
      setTimeout(() => setPttSaved(false), 2000);
    }
  };

  return (
    <Stack gap="md">
      <Title order={4}>{t('privacy.title')}</Title>
      <Divider my="0" />

      <Switch
        checked={enabled ?? false}
        disabled={enabled === null}
        onChange={(e) =>
          void window.electronSettings.setAnalyticsEnabled(e.currentTarget.checked).then(setEnabled)
        }
        label={t('privacy.analytics.label')}
        description={t('privacy.analytics.description')}
      />

      <Divider my="xs" />

      <Switch
        checked={bg?.quitOnWindowClose ?? false}
        disabled={!bg}
        onChange={(e) => void updateBg({ quitOnWindowClose: e.currentTarget.checked })}
        label="Quit on window close"
        description="Exit Uvi completely when closing the main window instead of hiding to the system tray."
      />

      <Switch
        checked={bg?.muteMicOnTrayHide ?? true}
        disabled={!bg}
        onChange={(e) => void updateBg({ muteMicOnTrayHide: e.currentTarget.checked })}
        label="Auto-mute microphone when hidden to tray"
        description="Automatically turn off the microphone whenever the main window is hidden to the system tray."
      />

      <Stack gap="xs">
        <Text size="sm" fw={500}>
          Global Push-to-Talk hotkey
        </Text>
        <Text size="xs" c="dimmed">
          Electron accelerator (e.g. Control+Shift+Space) to trigger one-shot voice capture even
          when Uvi is not focused. Applied immediately without restart.
        </Text>
        <Group gap="xs" align="center">
          <TextInput
            maw={260}
            value={pttDraft}
            disabled={!bg}
            onChange={(e) => setPttDraft(e.currentTarget.value)}
            placeholder="Control+Shift+Space"
          />
          <Button size="xs" variant="default" disabled={!bg} onClick={() => void savePtt()}>
            Apply
          </Button>
          {bg?.globalPttHotkey && (
            <Button
              size="xs"
              variant="subtle"
              color="red"
              disabled={!bg}
              onClick={() => void updateBg({ globalPttHotkey: '' })}
            >
              Clear
            </Button>
          )}
          {pttSaved && !bg?.pttHotkeyError && (
            <Text size="xs" c="teal">
              Saved
            </Text>
          )}
        </Group>
        {bg?.pttHotkeyError && (
          <Text size="xs" c="red">
            {bg.pttHotkeyError}
          </Text>
        )}
      </Stack>
    </Stack>
  );
}

export { SettingsPrivacyPage };
