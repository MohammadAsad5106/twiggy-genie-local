import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizeFsPath(filePath: string): string {
  const absolute = resolve(filePath);
  try {
    return realpathSync(absolute).toLowerCase();
  } catch {
    return absolute.toLowerCase();
  }
}

export function isMainModule(metaUrl: string, argvEntry: string | undefined = process.argv[1]): boolean {
  if (!argvEntry) return false;
  return normalizeFsPath(fileURLToPath(metaUrl)) === normalizeFsPath(argvEntry);
}
