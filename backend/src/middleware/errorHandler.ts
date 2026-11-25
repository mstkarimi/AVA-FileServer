import { Request, Response, NextFunction } from 'express';
import { PathTraversalError } from '../utils/safePath';
import { logger } from '../logger';

export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof PathTraversalError) {
    res.status(400).json({ error: 'Invalid path', code: 'PATH_TRAVERSAL' });
    return;
  }

  // A path that does not exist (renamed, moved or deleted) is a 404, not a server fault.
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
    return;
  }

  logger.error({ err, path: req.path }, 'Unhandled error');
  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
}
