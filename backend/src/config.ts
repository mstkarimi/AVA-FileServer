function require_env(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

export const config = {
  port: parseInt(process.env['PORT'] || '3000', 10),
  jwtSecret: require_env('JWT_SECRET'),
  adminUsername: require_env('ADMIN_USERNAME'),
  adminPassword: require_env('ADMIN_PASSWORD'),
  sftpUsername: require_env('SFTP_USERNAME'),
  sftpPassword: require_env('SFTP_PASSWORD'),
  publicUrl: require_env('PUBLIC_URL'),
  filesRoot: process.env['FILES_ROOT'] || '/data/files',
  trashRoot: process.env['TRASH_ROOT'] || '/data/trash',
  dbPath: process.env['DB_PATH'] || '/data/db/fileserver.db',
  jwtExpiry: '24h',
  uploadMaxBytes: 100 * 1024 * 1024, // 100 MB
  // Item 14: how long deleted items stay recoverable in the trash
  trashRetentionDays: parseInt(process.env['TRASH_RETENTION_DAYS'] || '30', 10),
  // How long the change journal (services/changeService.ts) keeps rows for outside followers.
  changesRetentionDays: parseInt(process.env['CHANGES_RETENTION_DAYS'] || '90', 10),
  // Item 4: download/bandwidth abuse guards (see services/downloadGuard.ts).
  // Per-IP concurrent stream cap — generous on purpose because the whole office
  // shares one NAT IP; it only blocks extreme parallel-connection abuse.
  // 20 -> 100 on 2026-12-18: class videos (BBB external video) make every
  // participant's browser stream the mp4 from a share link, and at 20 the OJT
  // classes got thousands of 429s while several rooms played a video at once.
  downloadMaxConcurrentPerIp: parseInt(process.env['DOWNLOAD_MAX_CONCURRENT_PER_IP'] || '100', 10),
  // Thumbnails get their OWN, much smaller pool. A per-tab client limiter can
  // never bound total load: seven open gallery tabs behind one NAT IP would
  // otherwise exhaust the download pool, and the casualties would be other
  // people's file transfers. With a separate pool, decoration can occupy at
  // most this many slots and real downloads keep their whole pool regardless.
  thumbMaxConcurrentPerIp: parseInt(process.env['THUMB_MAX_CONCURRENT_PER_IP'] || '6', 10),
  // Per-connection speed ceiling in MB/s. 0 = unlimited (disabled). Enable once
  // a sane per-link speed for this server's uplink is chosen.
  downloadRateLimitMbps: parseFloat(process.env['DOWNLOAD_RATE_LIMIT_MBPS'] || '0'),
} as const;
