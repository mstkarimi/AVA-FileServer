import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { requireAuth, requireAdmin, AuthRequest } from '../middleware/auth';
import { listDir, moveEntry, makeDir, renameEntry } from '../services/fileService';
import { safePath } from '../utils/safePath';
import { config } from '../config';
import { userCanAccess, filterListing } from '../services/permissionService';
import { getSharesForPaths, shareUrl } from '../services/shareService';
import { moveToTrash } from '../services/trashService';
import { entryId, listChanges, locateById, recordChange, recordExisting, relOf, visibilityFor } from '../services/changeService';

const router = Router();
router.use(requireAuth);

const upload = multer({
  dest: `${config.filesRoot}/.tmp`,
  limits: { fileSize: config.uploadMaxBytes },
});

// LIST — both roles, scoped for viewers
router.get('/', (req: AuthRequest, res: Response): void => {
  const qPath = (req.query['path'] as string) || '/';

  if (!userCanAccess(req.userId!, req.role!, qPath, { mode: 'navigate' })) {
    res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    return;
  }

  const entries = listDir(qPath);
  const filtered = filterListing(req.userId!, req.role!, qPath, entries);

  // Enrich each entry with its existing share URL (if any) so the UI can show "copy link" inline.
  const cur = qPath.replace(/^\/+|\/+$/g, '');
  const relPaths = filtered.map(e => (cur ? `${cur}/${e.name}` : e.name));
  const shareMap = getSharesForPaths(relPaths);
  const enriched = filtered.map(e => {
    const rel = cur ? `${cur}/${e.name}` : e.name;
    const sh = shareMap.get(rel);
    if (!sh) return e;
    return { ...e, shareUrl: shareUrl(sh.hash, sh.file_path, sh.share_type) };
  });

  res.json(enriched);
});

// Upload — admin always allowed; teacher allowed only into their permitted folders.
router.post('/upload', upload.array('files'), (req: AuthRequest, res: Response): void => {
  const qPath = (req.query['path'] as string) || '/';

  if (req.role !== 'admin') {
    if (req.role !== 'teacher') {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      return;
    }
    // Teacher: must have direct write-access to the target folder
    if (!userCanAccess(req.userId!, req.role, qPath, { mode: 'access' })) {
      res.status(403).json({ error: 'No permission to upload here', code: 'FORBIDDEN' });
      return;
    }
  }

  const destDir = safePath(qPath);

  if (!Array.isArray(req.files) || req.files.length === 0) {
    res.status(400).json({ error: 'No files uploaded', code: 'NO_FILES' });
    return;
  }

  const results: { name: string; size: number }[] = [];
  for (const file of req.files as Express.Multer.File[]) {
    const destPath = path.join(destDir, file.originalname);
    safePath(path.relative(config.filesRoot, destPath));
    fs.renameSync(file.path, destPath);
    recordExisting('upload', relOf(path.relative(config.filesRoot, destPath)), req.userId ?? null);
    results.push({ name: file.originalname, size: file.size });
  }

  res.json(results);
});

// Web deletes move the entry into the trash (item 14) so it can be restored
// within the retention window. Permanent removal happens via the Trash tab.
router.delete('/', requireAdmin, (req: AuthRequest, res: Response): void => {
  const qPath = (req.query['path'] as string) || '';
  if (!qPath) {
    res.status(400).json({ error: 'Path required', code: 'MISSING_PATH' });
    return;
  }
  const rel = relOf(qPath);
  const st = fs.statSync(safePath(qPath));
  const item = moveToTrash(qPath, req.userId ?? null);
  recordChange('delete', rel, { type: st.isDirectory() ? 'dir' : 'file', id: entryId(st), userId: req.userId ?? null });
  res.json({ ok: true, trashed: true, id: item.id });
});

router.post('/move', requireAdmin, (req: AuthRequest, res: Response): void => {
  const { from, to } = req.body as { from?: string; to?: string };
  if (!from || !to) {
    res.status(400).json({ error: 'from and to required', code: 'MISSING_FIELDS' });
    return;
  }
  moveEntry(from, to, req.userId ?? null);
  res.json({ ok: true });
});

router.post('/mkdir', requireAdmin, (req: AuthRequest, res: Response): void => {
  const { path: parentPath, name } = req.body as { path?: string; name?: string };
  if (!parentPath || !name) {
    res.status(400).json({ error: 'path and name required', code: 'MISSING_FIELDS' });
    return;
  }
  makeDir(parentPath, name, req.userId ?? null);
  res.json({ ok: true });
});

router.post('/rename', requireAdmin, (req: AuthRequest, res: Response): void => {
  const { path: entryPath, newName } = req.body as { path?: string; newName?: string };
  if (!entryPath || !newName) {
    res.status(400).json({ error: 'path and newName required', code: 'MISSING_FIELDS' });
    return;
  }
  renameEntry(entryPath, newName, req.userId ?? null);
  res.json({ ok: true });
});

// CHANGE JOURNAL — every change made through AVA, oldest first, for outside followers (Sabrina's class library).
// Read with a cursor: ?since=<next from the previous page>. A caller sees the rows its own grants reach.
router.get('/changes', (req: AuthRequest, res: Response): void => {
  const since = Math.max(0, parseInt((req.query['since'] as string) || '0', 10) || 0);
  const limit = Math.min(1000, Math.max(1, parseInt((req.query['limit'] as string) || '500', 10) || 500));
  res.json(listChanges(since, limit, visibilityFor(req.userId!, req.role!)));
});

// LOCATE — where is the file/folder with this stable id now? For a change made outside AVA (SFTP, a shell),
// which the journal cannot see. 404 when it is gone (or outside the caller's grants).
router.get('/locate', (req: AuthRequest, res: Response): void => {
  const id = (req.query['id'] as string) || '';
  const type = req.query['type'] === 'dir' || req.query['type'] === 'file' ? (req.query['type'] as 'dir' | 'file') : undefined;
  if (!/^[0-9a-z]+(\.[0-9a-z]+)?$/.test(id)) {
    res.status(400).json({ error: 'id required', code: 'MISSING_FIELDS' });
    return;
  }
  const found = locateById(id, type);
  if (found === null || !userCanAccess(req.userId!, req.role!, found, { mode: 'access' })) {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
    return;
  }
  res.json({ path: found });
});

export default router;
