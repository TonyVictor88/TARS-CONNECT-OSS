// SPDX-License-Identifier: MIT
// Zero-Agent-by-default loopback updater API.
// Runs dry-run preflight FIRST; applies automatically when safe, otherwise pauses cleanly
// and returns a copyable Agent intervention prompt without overwriting local customizations.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildAgentInterventionPrompt,
  checkLatestRelease,
  classifyAutoUpdatePreflight,
  readCurrentVersion,
  upgradeFromRelease,
} from '../../scripts/updater.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_REPO = 'TonyVictor88/TARS-CONNECT-OSS';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/** Detect files that commonly carry local live-fork customizations on private installs. */
export function detectLocalForkGuards(targetDir: string): string[] {
  const guards: string[] = [];
  // Private monorepo marker: `vivian/` exists alongside `qq-bridge/src/bridge.js`.
  if (
    fs.existsSync(path.join(targetDir, 'vivian'))
    && fs.existsSync(path.join(targetDir, 'qq-bridge', 'src', 'bridge.js'))
  ) {
    guards.push('qq-bridge/src/bridge.js');
  }
  return guards;
}

export function createUpdaterApiHandler(options?: {
  targetDir?: string;
  repo?: string;
  checkImpl?: typeof checkLatestRelease;
  upgradeImpl?: typeof upgradeFromRelease;
}) {
  const targetDir = options?.targetDir ?? REPO_ROOT;
  const repo = options?.repo ?? DEFAULT_REPO;
  const checkImpl = options?.checkImpl ?? checkLatestRelease;
  const upgradeImpl = options?.upgradeImpl ?? upgradeFromRelease;
  let busy = false;

  return async function handleUpdaterApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (!pathname.startsWith('/api/updater/')) return false;

    if (req.method === 'GET' && pathname === '/api/updater/check') {
      const currentVersion = readCurrentVersion(targetDir);
      try {
        const info = await checkImpl({ repo, currentVersion });
        const divergedFiles = detectLocalForkGuards(targetDir);
        if (!info.ok) {
          sendJson(res, 200, {
            ok: false,
            mode: 'needs_agent',
            currentVersion,
            error: info.error || 'check_failed',
            agentPrompt: buildAgentInterventionPrompt({
              currentVersion,
              latestVersion: info.latestVersion || 'unknown',
              reason: String(info.error || 'check_failed'),
              releaseUrl: info.releaseUrl || '',
            }),
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          currentVersion,
          latestVersion: info.latestVersion,
          hasUpdate: Boolean(info.hasUpdate),
          releaseUrl: info.releaseUrl || '',
          localForkGuards: divergedFiles,
          notes: info.notes || '',
        });
        return true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        sendJson(res, 200, {
          ok: false,
          mode: 'needs_agent',
          currentVersion,
          error: 'check_exception',
          detail,
          agentPrompt: buildAgentInterventionPrompt({
            currentVersion,
            latestVersion: 'unknown',
            reason: 'check_exception',
            detail,
          }),
        });
        return true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/updater/auto-upgrade') {
      const ct = String(req.headers['content-type'] || '');
      if (!ct.toLowerCase().includes('application/json')) {
        sendJson(res, 415, { ok: false, error: 'content_type_must_be_json' });
        return true;
      }
      if (busy) {
        sendJson(res, 409, { ok: false, error: 'updater_busy' });
        return true;
      }
      busy = true;
      const currentVersion = readCurrentVersion(targetDir);
      try {
        // Step 1: Always dry-run first (downloads to temp, checks size + SHA-256, touches 0 target files).
        const divergedFiles = detectLocalForkGuards(targetDir);
        const dry = await upgradeImpl({ repo, currentVersion, targetDir, dryRun: true });
        const verdict = classifyAutoUpdatePreflight({
          dryRunResult: dry,
          divergedFiles,
          currentVersion,
          targetVersion: String(dry?.toVersion || dry?.latestVersion || 'unknown'),
          releaseUrl: String(dry?.releaseUrl || ''),
        });
        if (verdict.action === 'up_to_date') {
          sendJson(res, 200, {
            ok: true,
            mode: 'up_to_date',
            currentVersion,
            latestVersion: String(dry?.latestVersion || currentVersion),
          });
          return true;
        }
        if (verdict.action === 'needs_agent') {
          sendJson(res, 200, {
            ok: false,
            mode: 'needs_agent',
            reason: verdict.reason,
            currentVersion,
            latestVersion: String(dry?.toVersion || dry?.latestVersion || 'unknown'),
            affectedFiles: verdict.affectedFiles ?? dry?.conflicts ?? [],
            agentPrompt: verdict.agentPrompt,
          });
          return true;
        }

        // Step 2: Clean fast-forward — apply automatically with full backup & additive config migration.
        const applied = await upgradeImpl({ repo, currentVersion, targetDir, dryRun: false });
        if (!applied || applied.ok === false) {
          sendJson(res, 200, {
            ok: false,
            mode: 'needs_agent',
            reason: String(applied?.error || 'apply_failed'),
            currentVersion,
            latestVersion: String(applied?.toVersion || dry?.toVersion || 'unknown'),
            backupDir: applied?.backupDir || null,
            agentPrompt: buildAgentInterventionPrompt({
              currentVersion,
              latestVersion: String(applied?.toVersion || dry?.toVersion || 'unknown'),
              reason: String(applied?.error || 'apply_failed'),
              backupDir: applied?.backupDir || null,
              conflicts: applied?.conflicts || [],
              releaseUrl: String(applied?.releaseUrl || dry?.releaseUrl || ''),
            }),
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          mode: 'auto_applied',
          fromVersion: currentVersion,
          toVersion: String(applied.toVersion || dry?.toVersion || ''),
          backupDir: applied.backupDir || null,
          createdCount: Array.isArray(applied.created) ? applied.created.length : 0,
          replacedCount: Array.isArray(applied.replaced) ? applied.replaced.length : 0,
          restartRequired: true,
        });
        return true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        sendJson(res, 200, {
          ok: false,
          mode: 'needs_agent',
          reason: 'updater_exception',
          detail,
          currentVersion,
          agentPrompt: buildAgentInterventionPrompt({
            currentVersion,
            latestVersion: 'unknown',
            reason: 'updater_exception',
            detail,
          }),
        });
        return true;
      } finally {
        busy = false;
      }
    }

    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  };
}
