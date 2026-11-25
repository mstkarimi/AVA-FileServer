import fs from 'fs';
import path from 'path';
import { getDb } from '../db';
import { config } from '../config';
import { safePath } from '../utils/safePath';
import { getUserPermissions, Role } from './permissionService';

/**
 * Change journal + stable ids.
 *
 * Everything that points INTO the file tree (share links, folder grants, and outside systems such as the
 * class library in Sabrina) used to refer to a file by its path, so a rename or move silently broke it.
 * Three things fix that:
 *  - relocate(): a rename/move rewrites AVA's own path-keyed rows (shares, folder grants) in the same step;
 *  - the journal: every change made through AVA is written to the `changes` table, and outside systems read it
 *    with a cursor (GET /api/files/changes?since=), so they follow a rename the moment it happens and never
 *    miss one, even if they were down at the time;
 *  - entryId(): a stable id per file/folder (inode + birth time) that survives rename and move, so a change
 *    made outside AVA (SFTP, a shell) can still be found again with locateById().
 */

export type ChangeOp = 'upload' | 'mkdir' | 'rename' | 'move' | 'delete' | 'restore';

export interface ChangeRow {
  seq: number;
  op: ChangeOp;
  path: string;
  old_path: string | null;
  type: 'file' | 'dir' | null;
  entry_id: string | null;
  by_user: number | null;
  at: number;
}

/** Stable id of a file/folder: inode + birth time. Rename and move (same disk) keep both; a new entry never
 * reuses both, so a recycled inode number cannot be mistaken for the old entry. */
export function entryId(st: fs.Stats): string {
  const born = Math.floor(st.birthtimeMs || 0);
  return born > 0 ? `${st.ino.toString(36)}.${born.toString(36)}` : st.ino.toString(36);
}

/** Canonical relative path ('' = root, no leading/trailing slash) of a user-supplied path. */
export function relOf(userPath: string): string {
  return path.relative(config.filesRoot, safePath(userPath)).split(path.sep).join('/');
}

export function recordChange(
  op: ChangeOp,
  relPath: string,
  opts: { oldPath?: string | null; type?: 'file' | 'dir' | null; id?: string | null; userId?: number | null } = {}
): void {
  getDb()
    .prepare(
      'INSERT INTO changes (op, path, old_path, type, entry_id, by_user, at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(op, relPath, opts.oldPath ?? null, opts.type ?? null, opts.id ?? null, opts.userId ?? null, Date.now());
}

/**
 * Move every row that points at `fromRel` (or inside it) to `toRel`: share links and folder grants.
 * SQL length()/substr() count characters, so the prefix arithmetic is right for any file name.
 * A grant that already exists at the target wins (UNIQUE(user_id, folder_path)); the leftover old one goes.
 * Returns how many rows moved, for the log.
 */
export function relocate(fromRel: string, toRel: string): { shares: number; grants: number } {
  const db = getDb();
  const under = 'file_path = @from OR substr(file_path, 1, length(@from) + 1) = @from || \'/\'';
  const shares = db
    .prepare(`UPDATE shares SET file_path = @to || substr(file_path, length(@from) + 1) WHERE ${under}`)
    .run({ from: fromRel, to: toRel }).changes;
  const gUnder = under.replace(/file_path/g, 'folder_path');
  const grants = db
    .prepare(`UPDATE OR IGNORE user_permissions SET folder_path = @to || substr(folder_path, length(@from) + 1) WHERE ${gUnder}`)
    .run({ from: fromRel, to: toRel }).changes;
  db.prepare(`DELETE FROM user_permissions WHERE ${gUnder}`).run({ from: fromRel });
  return { shares, grants };
}

/**
 * Rename/move on disk, then (one DB transaction) carry the links and grants along and write the journal row.
 * If the DB step fails the disk rename is undone, so disk and links never disagree.
 */
export function moveWithLinks(
  fromUser: string,
  toUser: string,
  op: 'rename' | 'move',
  userId: number | null
): { from: string; to: string } {
  const absFrom = safePath(fromUser);
  const absTo = safePath(toUser);
  const fromRel = relOf(fromUser);
  const toRel = relOf(toUser);
  if (fromRel === '') throw new Error('cannot move the root folder');
  const st = fs.statSync(absFrom);
  fs.renameSync(absFrom, absTo);
  try {
    getDb().transaction(() => {
      relocate(fromRel, toRel);
      recordChange(op, toRel, { oldPath: fromRel, type: st.isDirectory() ? 'dir' : 'file', id: entryId(st), userId });
    })();
  } catch (err) {
    try { fs.renameSync(absTo, absFrom); } catch { /* the original error is the one to report */ }
    throw err;
  }
  return { from: fromRel, to: toRel };
}

/** Best-effort journal row for a path that now exists (upload, mkdir, restore). Never fails the request. */
export function recordExisting(op: ChangeOp, relPath: string, userId: number | null): void {
  try {
    const st = fs.statSync(safePath(relPath));
    recordChange(op, relPath, { type: st.isDirectory() ? 'dir' : 'file', id: entryId(st), userId });
  } catch {
    recordChange(op, relPath, { userId });
  }
}

/** Who can see which journal rows: the same reach as listing (a granted folder, inside it, or on the way to it). */
export function visibilityFor(userId: number, role: Role): (rel: string | null) => boolean {
  if (role === 'admin') return () => true;
  const perms = getUserPermissions(userId);
  if (perms.includes('')) return () => true;
  return (rel) =>
    rel !== null &&
    (rel === '' || perms.some(g => rel === g || rel.startsWith(g + '/') || g.startsWith(rel + '/')));
}

export interface ChangesPage {
  items: { seq: number; op: ChangeOp; path: string; oldPath: string | null; type: string | null; id: string | null; at: number }[];
  /** Cursor for the next call: the last row READ (visible or not), so hidden rows are skipped, not re-read. */
  next: number;
  /** Newest seq in the journal (a fresh follower starts here). */
  latest: number;
  /** Oldest seq still kept; a follower whose cursor is older than oldest-1 has missed rows and must re-check. */
  oldest: number;
  more: boolean;
}

export function listChanges(since: number, limit: number, canSee: (rel: string | null) => boolean): ChangesPage {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM changes WHERE seq > ? ORDER BY seq LIMIT ?')
    .all(since, limit) as ChangeRow[];
  const bounds = db.prepare('SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM changes').get() as { lo: number | null; hi: number | null };
  return {
    items: rows
      .filter(r => canSee(r.path) || canSee(r.old_path))
      .map(r => ({ seq: r.seq, op: r.op, path: r.path, oldPath: r.old_path, type: r.type, id: r.entry_id, at: r.at })),
    next: rows.length ? rows[rows.length - 1].seq : since,
    latest: bounds.hi ?? 0,
    oldest: bounds.lo ?? 0,
    more: rows.length === limit,
  };
}

/** Drop journal rows past the retention window. Safe on a timer. */
export function pruneChanges(): number {
  const cutoff = Date.now() - config.changesRetentionDays * 24 * 60 * 60 * 1000;
  return getDb().prepare('DELETE FROM changes WHERE at < ?').run(cutoff).changes;
}

/**
 * Find a file/folder by its stable id anywhere in the tree (for a change made outside AVA). A walk of the
 * whole tree; with `type: 'dir'` files are skipped without a stat. Returns the relative path or null.
 */
export function locateById(id: string, type?: 'file' | 'dir'): string | null {
  const stack: string[] = [''];
  let seen = 0;
  while (stack.length) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(config.filesRoot, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name === '.tmp') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const isDir = e.isDirectory();
      if (isDir) stack.push(childRel);
      if (++seen > 500_000) return null;
      if (type && (type === 'dir') !== isDir) continue;
      if (!isDir && !e.isFile()) continue;
      try {
        if (entryId(fs.statSync(path.join(config.filesRoot, childRel))) === id) return childRel;
      } catch { /* vanished mid-walk */ }
    }
  }
  return null;
}
