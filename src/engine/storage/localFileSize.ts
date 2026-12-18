import { File } from 'expo-file-system';

/** Bytes on disk, or undefined for a missing or unreadable file (Expo reports both as 0). */
export function localFileSize(uri: string): number | undefined {
  try {
    const size = new File(uri.startsWith('/') ? 'file://' + uri : uri).size;
    return typeof size === 'number' && size > 0 ? size : undefined;
  } catch {
    return undefined;
  }
}
