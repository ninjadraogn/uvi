// Fork build hygiene: GA4 telemetry is permanently disabled.

/** Always returns null so telemetry UI remains disabled and zero network traffic is sent. */
export function getAnalyticsEnabled(): boolean | null {
  return null;
}

export function initAnalytics(): void {
  // No-op: telemetry stripped in hardened fork.
}

export function setAnalyticsEnabled(_enabled: boolean): void {
  void _enabled;
  // No-op: telemetry stripped in hardened fork.
}
