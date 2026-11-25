import fs from 'fs';
import path from 'path';
import { safePath } from '../utils/safePath';
import { config } from '../config';
import { entryId, moveWithLinks, recordExisting, relOf } from './changeService';

export interface FileEntry {
  name: string;
  type: 'file' | 'dir';
  size: number;
  modified: number;
  /** Stable id (survives rename/move) — see changeService.entryId. */
  id: string;
}

export function listDir(dirPath: string): FileEntry[] {
  const resolved = safePath(dirPath);
  const entries = fs.readdirSync(resolved, { withFileTypes: true });

  return entries
    .filter(e => (e.isFile() || e.isDirectory()) && e.name !== '.tmp')
    .map(e => {
      const full = path.join(resolved, e.name);
      const stat = fs.statSync(full);
      return {
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file',
        size: stat.size,
        modified: stat.mtimeMs,
        id: entryId(stat),
      } as FileEntry;
    })
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      // Natural/numeric order so "2" sorts before "10" (not lexicographic 1,10,2).
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
}

export function deleteEntry(entryPath: string, recursive = false): void {
  const resolved = safePath(entryPath);
  const stat = fs.statSync(resolved);

  if (stat.isDirectory()) {
    if (recursive) {
      fs.rmSync(resolved, { recursive: true, force: true });
    } else {
      fs.rmdirSync(resolved);
    }
  } else {
    fs.unlinkSync(resolved);
  }
}

/** Move, carrying share links and folder grants along (and journaling it) — see changeService. */
export function moveEntry(fromPath: string, toPath: string, userId: number | null = null): void {
  moveWithLinks(fromPath, toPath, 'move', userId);
}

export function makeDir(parentPath: string, name: string, userId: number | null = null): void {
  const parent = safePath(parentPath);
  const newDir = path.join(parent, name);
  // Validate the combined path as well
  safePath(path.relative(config.filesRoot, newDir));
  fs.mkdirSync(newDir, { recursive: true });
  recordExisting('mkdir', relOf(path.relative(config.filesRoot, newDir)), userId);
}

/** Rename, carrying share links and folder grants along (and journaling it) — see changeService. */
export function renameEntry(entryPath: string, newName: string, userId: number | null = null): void {
  const resolved = safePath(entryPath);
  const dir = path.dirname(resolved);
  const newResolved = path.join(dir, newName);
  // Ensure new name doesn't escape
  const newRel = path.relative(config.filesRoot, newResolved);
  safePath(newRel);
  moveWithLinks(entryPath, newRel, 'rename', userId);
}

export function resolveFilePath(relativePath: string): string {
  return safePath(relativePath);
}
