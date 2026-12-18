type VersionConfig = {
  version?: string;
  ios?: { version?: string; buildNumber?: string };
  android?: { version?: string; versionCode?: number };
};

type NativeVersion = { version: string | null; build: string | null };

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function appVersionLabel(
  config: VersionConfig | null | undefined,
  platform: string,
  native?: NativeVersion
): string {
  const override = platform === 'ios' || platform === 'android' ? config?.[platform]?.version : undefined;
  const version = trimmed(native?.version) || trimmed(override) || trimmed(config?.version);
  if (!version) return 'unknown';

  const installedBuild = trimmed(native?.build);
  let build = '';
  if (platform === 'ios') {
    build = installedBuild || trimmed(config?.ios?.buildNumber);
  } else if (platform === 'android') {
    const code = config?.android?.versionCode;
    if (/^[1-9]\d*$/.test(installedBuild)) build = installedBuild;
    else if (typeof code === 'number' && Number.isInteger(code) && code > 0) build = String(code);
  }
  return build ? `${version} (${build})` : version;
}
