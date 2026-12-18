type VersionConfig = {
  version?: string;
  ios?: { buildNumber?: string };
  android?: { versionCode?: number };
};

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function appVersionLabel(config: VersionConfig | null | undefined, platform: string): string {
  const version = trimmed(config?.version);
  if (!version) return 'unknown';

  let build = '';
  if (platform === 'ios') {
    build = trimmed(config?.ios?.buildNumber);
  } else if (platform === 'android') {
    const code = config?.android?.versionCode;
    if (typeof code === 'number' && Number.isInteger(code) && code > 0) build = String(code);
  }
  return build ? `${version} (${build})` : version;
}
