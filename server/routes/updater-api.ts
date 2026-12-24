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
  detectInstallVariant,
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
      const variant = detectInstallVariant(targetDir);
      try {
        const info = await checkImpl({ repo, currentVersion, variant });
        const divergedFiles = detectLocalForkGuards(targetDir);
        if (!info.ok) {
          sendJson(res, 200, {
            ok: false,
            mode: 'needs_agent',
            currentVersion,
            variant,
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
          variant,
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
      const variant = detectInstallVariant(targetDir);
      try {
        // Step 1: Always dry-run first (downloads to temp, locks variant + version + sha256, touches 0 target files).
        const divergedFiles = detectLocalForkGuards(targetDir);
        const dry = await upgradeImpl({ repo, currentVersion, variant, targetDir, dryRun: true });
        const expectedVersion = dry?.toVersion ? String(dry.toVersion).replace(/^v/, '') : '';
        const expectedSha256 = dry?.sha256 ? String(dry.sha256).trim().toLowerCase() : '';
        const verdict = classifyAutoUpdatePreflight({
          dryRunResult: dry,
          divergedFiles,
          currentVersion,
          targetVersion: String(expectedVersion || dry?.latestVersion || 'unknown'),
          releaseUrl: String(dry?.releaseUrl || ''),
          modifiedFiles: Array.isArray(dry?.modifiedFiles) ? dry.modifiedFiles : [],
          hasBaseline: dry?.hasBaseline !== false,
          requireBaseline: true,
        });
        if (verdict.action === 'up_to_date') {
          sendJson(res, 200, {
            ok: true,
            mode: 'up_to_date',
            currentVersion,
            variant,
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
            variant,
            latestVersion: String(expectedVersion || dry?.latestVersion || 'unknown'),
            affectedFiles: verdict.affectedFiles ?? dry?.conflicts ?? [],
            agentPrompt: verdict.agentPrompt,
          });
          return true;
        }

        // Step 2: Apply bound to the exact preflight variant, version, and SHA-256.
        const applied = await upgradeImpl({
          repo,
          currentVersion,
          variant,
          expectedVersion: expectedVersion || null,
          expectedSha256: expectedSha256 || null,
          targetDir,
          dryRun: false,
        });
        if (!applied || applied.ok === false || applied.upToDate === true) {
          const reason = applied?.upToDate === true
            ? 'release_changed_since_preflight'
            : String(applied?.error || 'apply_failed');
          sendJson(res, 200, {
            ok: false,
            mode: 'needs_agent',
            reason,
            currentVersion,
            variant,
            latestVersion: String(applied?.toVersion || applied?.latestVersion || expectedVersion || 'unknown'),
            backupDir: applied?.backupDir || null,
            agentPrompt: buildAgentInterventionPrompt({
              currentVersion,
              latestVersion: String(applied?.toVersion || applied?.latestVersion || expectedVersion || 'unknown'),
              reason,
              backupDir: applied?.backupDir || null,
              conflicts: applied?.conflicts || [],
              releaseUrl: String(applied?.releaseUrl || dry?.releaseUrl || ''),
            }),
          });
          return true;
        }
        // Step 3: Verify actual on-disk package.json version matches expected target before claiming auto_applied.
        const afterVersion = readCurrentVersion(targetDir);
        if (expectedVersion && afterVersion !== expectedVersion) {
          sendJson(res, 200, {
            ok: false,
            mode: 'needs_agent',
            reason: 'post_apply_version_mismatch',
            detail: `预期落盘版本 v${expectedVersion}，实读 v${afterVersion}`,
            currentVersion: afterVersion,
            variant,
            latestVersion: expectedVersion,
            backupDir: applied.backupDir || null,
            agentPrompt: buildAgentInterventionPrompt({
              currentVersion: afterVersion,
              latestVersion: expectedVersion,
              reason: 'post_apply_version_mismatch',
              detail: `预期落盘版本 v${expectedVersion}，实读 v${afterVersion}`,
              backupDir: applied.backupDir || null,
              releaseUrl: String(applied?.releaseUrl || dry?.releaseUrl || ''),
            }),
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          mode: 'auto_applied',
          variant,
          fromVersion: currentVersion,
          toVersion: afterVersion || expectedVersion,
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
