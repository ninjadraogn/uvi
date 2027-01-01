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
