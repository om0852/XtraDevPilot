// File writers shared by the MCP server and the CLI, so path safety lives in one place.
import fs from 'fs';
import path from 'path';
import { safeJoin } from '../util/safe-path.js';

/**
 * Write the files returned by the extension's DOWNLOAD_SOURCES under targetDir.
 * Every relativePath comes from page URLs, so it is joined with safeJoin and any entry
 * that would land outside targetDir is skipped and reported.
 * @returns {{outputDir, totalFiles, totalSizeKB, manifestPath, breakdown, skipped: string[], blockedUrls: string[]}}
 */
export function saveSources(targetDir, data = {}) {
  fs.mkdirSync(targetDir, { recursive: true });
  const breakdown = { scripts: 0, styles: 0, sourcemaps: 0, images: 0, fonts: 0, other: 0 };
  const skipped = [];
  let totalBytes = 0;
  let written = 0;

  for (const f of Array.isArray(data.files) ? data.files : []) {
    const rel = typeof f.relativePath === 'string' ? f.relativePath : '';
    const fullPath = safeJoin(targetDir, rel);
    if (!fullPath) { skipped.push(rel); continue; }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    if (f.isBinary && f.base64) {
      const buf = Buffer.from(f.base64, 'base64');
      fs.writeFileSync(fullPath, buf);
      totalBytes += buf.length;
    } else if (f.content !== undefined) {
      fs.writeFileSync(fullPath, String(f.content), 'utf8');
      totalBytes += Buffer.byteLength(String(f.content), 'utf8');
    } else {
      continue;
    }
    written++;
    const prefix = rel.replace(/\\/g, '/').split('/')[0];
    if (breakdown[prefix] !== undefined) breakdown[prefix]++;
    else breakdown.other++;
  }

  const manifestPath = path.join(targetDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(data.manifest || [], null, 2), 'utf8');

  return {
    status: 'success',
    outputDir: targetDir,
    totalFiles: written,
    totalSizeKB: Math.round((totalBytes / 1024) * 100) / 100,
    manifestPath,
    breakdown,
    skipped,
    blockedUrls: Array.isArray(data.blocked) ? data.blocked : []
  };
}
