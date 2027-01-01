// ============================================
// STORE SECRETS — transparent field-level encryption for config.json, mcp.json, mcp-oauth.json
// ============================================

import type { ModulesSettings, ModuleConfig, ProviderConfig } from '../modules/types';
import type { SearchSettings, SearchProviderConfig } from '../search/types';
import {
  decryptOptionalSecret,
  decryptSecretJson,
  decryptSecretRecord,
  encryptOptionalSecret,
  encryptSecretJson,
  encryptSecretRecord,
  isEncryptedSecret,
} from './secrets';

function mapModuleProviders(
  mod: ModuleConfig | undefined,
  transform: (apiKey: string | undefined) => string | undefined,
): ModuleConfig | undefined {
  if (!mod) return mod;
  return {
    ...mod,
    providers: (mod.providers ?? []).map((p): ProviderConfig => {
      if ('apiKey' in p && p.apiKey !== undefined) {
        return { ...p, apiKey: transform(p.apiKey) } as ProviderConfig;
      }
      return p;
    }),
  };
}

export function encryptModulesSettings(
  settings: ModulesSettings | undefined,
): ModulesSettings | undefined {
  if (!settings) return settings;
  return {
    stt: mapModuleProviders(settings.stt, encryptOptionalSecret) ?? settings.stt,
    llm: mapModuleProviders(settings.llm, encryptOptionalSecret) ?? settings.llm,
    tts: mapModuleProviders(settings.tts, encryptOptionalSecret) ?? settings.tts,
  };
}

export function decryptModulesSettings(
  settings: ModulesSettings | undefined,
): ModulesSettings | undefined {
  if (!settings) return settings;
  return {
    stt: mapModuleProviders(settings.stt, decryptOptionalSecret) ?? settings.stt,
    llm: mapModuleProviders(settings.llm, decryptOptionalSecret) ?? settings.llm,
    tts: mapModuleProviders(settings.tts, decryptOptionalSecret) ?? settings.tts,
  };
}

function mapSearchProviders(
  settings: SearchSettings | undefined,
  transform: (apiKey: string | undefined) => string | undefined,
): SearchSettings | undefined {
  if (!settings) return settings;
  return {
    ...settings,
    providers: (settings.providers ?? []).map((p): SearchProviderConfig => {
      if ('apiKey' in p && p.apiKey !== undefined) {
        return { ...p, apiKey: transform(p.apiKey) } as SearchProviderConfig;
      }
      return p;
    }),
  };
}

export function encryptSearchSettings(
  settings: SearchSettings | undefined,
): SearchSettings | undefined {
  return mapSearchProviders(settings, encryptOptionalSecret);
}

export function decryptSearchSettings(
  settings: SearchSettings | undefined,
): SearchSettings | undefined {
  return mapSearchProviders(settings, decryptOptionalSecret);
}

export interface ConnectorSecretFields {
  apiKey?: string;
  oauthClientSecret?: string;
  env?: Record<string, string>;
}

export function encryptConnectorSecrets<T extends ConnectorSecretFields>(connector: T): T {
  return {
    ...connector,
    ...(connector.apiKey !== undefined ? { apiKey: encryptOptionalSecret(connector.apiKey) } : {}),
    ...(connector.oauthClientSecret !== undefined
      ? { oauthClientSecret: encryptOptionalSecret(connector.oauthClientSecret) }
      : {}),
    ...(connector.env !== undefined ? { env: encryptSecretRecord(connector.env) } : {}),
  };
}

export function decryptConnectorSecrets<T extends ConnectorSecretFields>(connector: T): T {
  return {
    ...connector,
    ...(connector.apiKey !== undefined ? { apiKey: decryptOptionalSecret(connector.apiKey) } : {}),
    ...(connector.oauthClientSecret !== undefined
      ? { oauthClientSecret: decryptOptionalSecret(connector.oauthClientSecret) }
      : {}),
    ...(connector.env !== undefined ? { env: decryptSecretRecord(connector.env) } : {}),
  };
}

export interface OAuthStateLike {
  tokens?: unknown;
  codeVerifier?: string;
  clientInformation?: unknown;
  state?: string;
  authServerInfo?: unknown;
}

export interface EncryptedOAuthState {
  tokens?: string;
  codeVerifier?: string;
  clientInformation?: string;
  state?: string;
  authServerInfo?: unknown;
}

export function encryptOAuthState(state: OAuthStateLike): EncryptedOAuthState {
  return {
    ...(state.tokens !== undefined ? { tokens: encryptSecretJson(state.tokens) } : {}),
    ...(state.codeVerifier !== undefined
      ? { codeVerifier: encryptOptionalSecret(state.codeVerifier) }
      : {}),
    ...(state.clientInformation !== undefined
      ? { clientInformation: encryptSecretJson(state.clientInformation) }
      : {}),
    ...(state.state !== undefined ? { state: state.state } : {}),
    ...(state.authServerInfo !== undefined ? { authServerInfo: state.authServerInfo } : {}),
  };
}

export function decryptOAuthState<T extends OAuthStateLike>(raw: OAuthStateLike): T {
  return {
    ...(raw.tokens !== undefined ? { tokens: decryptSecretJson(raw.tokens) } : {}),
    ...(raw.codeVerifier !== undefined
      ? { codeVerifier: decryptOptionalSecret(raw.codeVerifier) }
      : {}),
    ...(raw.clientInformation !== undefined
      ? { clientInformation: decryptSecretJson(raw.clientInformation) }
      : {}),
    ...(raw.state !== undefined ? { state: raw.state } : {}),
    ...(raw.authServerInfo !== undefined ? { authServerInfo: raw.authServerInfo } : {}),
  } as T;
}

function isPlaintextSecret(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && !isEncryptedSecret(value);
}

export function hasPlaintextModulesSecrets(settings: ModulesSettings | undefined): boolean {
  if (!settings) return false;
  for (const mod of [settings.stt, settings.llm, settings.tts]) {
    for (const p of mod?.providers ?? []) {
      if ('apiKey' in p && isPlaintextSecret(p.apiKey)) return true;
    }
  }
  return false;
}

export function hasPlaintextSearchSecrets(settings: SearchSettings | undefined): boolean {
  if (!settings) return false;
  for (const p of settings.providers ?? []) {
    if ('apiKey' in p && isPlaintextSecret(p.apiKey)) return true;
  }
  return false;
}

export function hasPlaintextConnectorSecrets(connector: ConnectorSecretFields): boolean {
  if (isPlaintextSecret(connector.apiKey)) return true;
  if (isPlaintextSecret(connector.oauthClientSecret)) return true;
  if (connector.env) {
    for (const v of Object.values(connector.env)) {
      if (isPlaintextSecret(v)) return true;
    }
  }
  return false;
}

export function hasPlaintextOAuthSecrets(raw: OAuthStateLike | undefined): boolean {
  if (!raw) return false;
  if (raw.tokens !== undefined && !isEncryptedSecret(raw.tokens)) return true;
  if (isPlaintextSecret(raw.codeVerifier)) return true;
  if (raw.clientInformation !== undefined && !isEncryptedSecret(raw.clientInformation)) return true;
  return false;
}

export interface SecretMigrationIO {
  getRawApiToken: () => string | undefined;
  setEncryptedApiToken: (v: string) => void;
  getRawWebhookSecret: () => string | undefined;
  setEncryptedWebhookSecret: (v: string) => void;
  getRawModules: () => ModulesSettings | undefined;
  setEncryptedModules: (v: ModulesSettings) => void;
  getRawSearch: () => SearchSettings | undefined;
  setEncryptedSearch: (v: SearchSettings) => void;
  getRawConnectors: () => ConnectorSecretFields[];
  setEncryptedConnectors: (v: ConnectorSecretFields[]) => void;
  getRawOAuth: () => Record<string, OAuthStateLike>;
  setEncryptedOAuth: (v: Record<string, EncryptedOAuthState>) => void;
}

/**
 * One-time startup migration: scans raw on-disk config/MCP/OAuth stores and re-encrypts
 * any non-empty secret lacking the `uvi-enc:v1:` prefix. Returns the count of migrated stores.
 */
export function migratePlaintextSecretsAtRest(io: SecretMigrationIO): number {
  let migrated = 0;

  const rawToken = io.getRawApiToken();
  if (isPlaintextSecret(rawToken)) {
    io.setEncryptedApiToken(encryptOptionalSecret(rawToken)!);
    migrated++;
  }

  const rawWh = io.getRawWebhookSecret();
  if (isPlaintextSecret(rawWh)) {
    io.setEncryptedWebhookSecret(encryptOptionalSecret(rawWh)!);
    migrated++;
  }

  const rawModules = io.getRawModules();
  if (rawModules && hasPlaintextModulesSecrets(rawModules)) {
    io.setEncryptedModules(encryptModulesSettings(rawModules)!);
    migrated++;
  }

  const rawSearch = io.getRawSearch();
  if (rawSearch && hasPlaintextSearchSecrets(rawSearch)) {
    io.setEncryptedSearch(encryptSearchSettings(rawSearch)!);
    migrated++;
  }

  const rawConnectors = io.getRawConnectors();
  if (rawConnectors.some((c) => hasPlaintextConnectorSecrets(c))) {
    io.setEncryptedConnectors(rawConnectors.map((c) => encryptConnectorSecrets(c)));
    migrated++;
  }

  const rawOAuth = io.getRawOAuth();
  if (Object.values(rawOAuth).some((s) => hasPlaintextOAuthSecrets(s))) {
    const encrypted: Record<string, EncryptedOAuthState> = {};
    for (const [id, st] of Object.entries(rawOAuth)) {
      encrypted[id] = encryptOAuthState(decryptOAuthState(st));
    }
    io.setEncryptedOAuth(encrypted);
    migrated++;
  }

  return migrated;
}
