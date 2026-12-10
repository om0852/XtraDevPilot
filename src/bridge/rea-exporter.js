import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { harEntries, redactCookies, redactHarHeaders } from '../redact/index.js';

const PKG_VERSION = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')).version;
  } catch (e) { return '0.0.0'; }
})();

/**
 * Exports XtraDevPilot live browser observation into REA (Reverse Engineer Anything)
 * canonical Evidence bundle format (schema io.github.morluto/rea).
 */
export function buildReaEvidenceBundle(options = {}) {
  const {
    tabInfo = {},
    harLog = {},
    domSnapshot = '',
    storage = {},
    cookies = [],
    endpoints = [],
    reconstruction = null,
    redaction = 'mask',
    headerPatterns = []
  } = options;
  // The CLI passes the full HAR ({log:{entries}}), the extension may return {entries}.
  const entries = harEntries(harLog);
  const harVersion = (harLog && harLog.log && harLog.log.version) || (harLog && harLog.version) || '1.2';

  const timestamp = new Date().toISOString();
  const pageUrl = tabInfo.url || 'about:blank';
  const pageTitle = tabInfo.title || 'Untitled Page';

  const rawJson = JSON.stringify({ pageUrl, timestamp, entriesCount: entries.length });
  const evidenceId = 'ev_' + crypto.createHash('sha256').update(rawJson).digest('hex').substring(0, 16);

  const evidenceRecord = {
    evidence_id: evidenceId,
    schema_version: "2.0.0",
    created_at: timestamp,
    provider: {
      id: "io.github.xtradevpilot.bridge",
      name: "XtraDevPilot Authenticated Chrome Bridge",
      version: PKG_VERSION
    },
    operation: "observe_web_session",
    subject: {
      type: "web_page",
      url: pageUrl,
      title: pageTitle,
      tabId: tabInfo.id || null
    },
    coverage: {
      scope: "authenticated_session",
      status: "complete"
    },
    normalized_result: {
      page: {
        url: pageUrl,
        title: pageTitle,
        domLengthBytes: Buffer.byteLength(domSnapshot || '', 'utf8')
      },
      network: {
        totalRequests: entries.length,
        harVersion
      },
      storage: {
        localStorageKeys: Object.keys(storage.localStorage || {}),
        sessionStorageKeys: Object.keys(storage.sessionStorage || {}),
        cookiesCount: cookies.length || 0
      },
      discoveredEndpoints: endpoints.slice(0, 50),
      reconstructionSummary: reconstruction ? {
        totalFiles: reconstruction.totalFiles,
        totalSizeKB: reconstruction.totalSizeKB,
        detectedTechStack: reconstruction.detectedTechStack
      } : null
    },
    raw_result: {
      // Session cookies and auth headers are masked by default: this file is often
      // shared, and the values would let anyone take over the signed-in session.
      har: redactHarHeaders(harLog, redaction, headerPatterns),
      cookies: redactCookies(cookies, redaction),
      domSample: domSnapshot ? domSnapshot.slice(0, 5000) : ''
    },
    limitations: redaction === 'off' ? [] : [`Cookie values and auth headers are ${redaction === 'drop' ? 'removed' : 'masked'} (redaction: ${redaction}).`]
  };

  return evidenceRecord;
}

/**
 * Saves a REA Evidence bundle to file.
 */
export function exportReaEvidenceToFile(evidenceData, outputPath) {
  const target = path.resolve(process.cwd(), outputPath || 'xtradevpilot-rea-evidence.json');
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  fs.writeFileSync(target, JSON.stringify(evidenceData, null, 2), 'utf8');
  return {
    savedTo: target,
    sizeBytes: fs.statSync(target).size,
    evidenceId: evidenceData.evidence_id
  };
}
