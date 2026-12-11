import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

export function readMarkdown(path: string): string {
  return readFileSync(path, 'utf-8').replace(/\r\n/g, '\n');
}

/* Temp file + rename, so a reader (the Vamp dev server) never sees a half-written file */
export function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  renameSync(tmp, path);
}
