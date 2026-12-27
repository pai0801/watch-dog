// src/routes/api.ts
// Machine-facing API routes: config, pulse, maintenance, status.
//
// Auth model:
// - /api/config, /api/pulse, /api/maintenance: project token required
//   (Authorization: Bearer {token}; legacy X-Project-Token removed 2026-09-04).
// - /api/status: public read-only status feed (documented behavior).

import { Hono } from 'hono';
import type { AppBindings, Check, ConfigPayload, Project, PulsePayload } from '../types';
import { extractProjectToken, authenticateProject, timingSafeEqual } from '../lib/auth';
import { clampRange, isValidCheckName, isValidProjectId } from '../lib/validate';
import { processCheckResult } from '../services/logic';
import { setMaintenance } from '../services/maintenance';
import { getTodayCfUsage, METRICS, quotaFor } from '../services/cfUsage';
import type { CfUsageData } from '../services/cfUsage';
import { getResourceDetailByLabel } from '../services/cfResources';
import type { ResourceDetail, ResourceGroupType } from '../services/cfResources';

const api = new Hono<{ Bindings: AppBindings }>();

/**
 * PUT /api/config
 * Update project and check configurations for an operator-created project
 * (registration itself is closed — see the handler body).
 */
api.put('/api/config', async (c) => {
  const db = c.env.DB;

  const token = extractProjectToken(c);
  if (!token) {
    return c.json({ error: 'Missing Authorization header (use: Authorization: Bearer {token})' }, 401);
  }

  try {
    const body = await c.req.json<ConfigPayload & {
      project_id: string;
      display_name: string;
    }>();

    const { project_id, display_name, checks } = body;
    // WD-02 replace-set: absent-from-payload checks of this project get
    // deleted (plus their logs). Default false keeps pure upsert semantics.
    const replaceSet = body.checks_replace === true;

    // Validate required fields
    if (!project_id || !display_name) {
      return c.json({ error: 'Missing required fields: project_id, display_name' }, 400);
    }

    // Project ids are interpolated into URLs, HTML attributes and check ids —
    // constrain the charset at ingestion instead of trusting output escaping.
    if (!isValidProjectId(project_id)) {
      return c.json(
        { error: 'Invalid project_id: use 1-63 chars of lowercase letters, digits or hyphens (must start alphanumeric)' },
        400
      );
    }

    if (!checks || !Array.isArray(checks)) {
      return c.json({ error: 'Missing or invalid checks array' }, 400);
    }

    // Closed registration (2026-09-05, TODO-REVIEW #17/#18): projects are
    // created by the operator via /admin only. Open self-registration let
    // anyone with the URL mint checks and then spam the alert channels (a
    // check that never pulses fires DEAD alerts into Slack). Config on an
    // existing project still needs only that project's token.
    const existingProject = await db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .bind(project_id)
      .first<Project>();

    if (!existingProject) {
      return c.json(
        { error: 'Project not found. Registration is closed — ask the operator to create it via /admin.' },
        404,
      );
    }
    if (!timingSafeEqual(existingProject.token, token)) {
      return c.json({ error: 'Invalid token for project' }, 403);
    }

    // Project row exists (operator-created); the client may rename its display
    await db
      .prepare('UPDATE projects SET display_name = ? WHERE id = ?')
      .bind(display_name, project_id)
      .run();

    // Upsert checks
    let registered = 0;
    const registeredNames: string[] = [];
    const now = Math.floor(Date.now() / 1000);
    for (const checkConfig of checks) {
      const {
        name,
        display_name: checkDisplayName,
        type,
        interval: rawInterval = 300,
        grace: rawGrace = 60,
        threshold: rawThreshold = 1,
        cooldown: rawCooldown = 900,
      } = checkConfig;

      // Validate check config
      if (!name || !type) {
        continue;
      }

      if (type !== 'heartbeat' && type !== 'event') {
        continue;
      }

      // Check names become `{projectId}:{name}` ids rendered in URLs and the
      // admin UI; constrain the charset at ingestion.
      if (!isValidCheckName(name)) {
        continue;
      }

      // Clamp numerics so nonsense values (interval=0, negative grace,
      // strings) cannot silently break the dead-man's-switch math.
      // clampRange (not clampInt) — clampInt's 3rd arg is a fallback for
      // non-numeric input, NOT an upper bound. Using clampInt here silently
      // stored out-of-range values (the same bug class 588eb79 fixed for
      // schedules, 2026-12-27). Long heartbeat intervals are supported:
      // interval up to 7 days (mirrors the scheduler hub's 10080-minute cap).
      const interval = clampRange(rawInterval, 10, 604800, 300);
      const grace = clampRange(rawGrace, 0, 3600, 60);
      const threshold = clampRange(rawThreshold, 1, 1, 1);
      const cooldown = clampRange(rawCooldown, 0, 900, 900);

      // Optional monitor toggle (WD-02): 0/1 updates it; absent keeps the
      // stored value. Two static statements instead of a dynamic column
      // list — the §B guard requires literal SQL in prepare calls.
      const monitor = checkConfig.monitor === 0 || checkConfig.monitor === 1 ? checkConfig.monitor : null;

      const checkId = `${project_id}:${name}`;
      // New heartbeat checks start their first deadline at registration time,
      // not at epoch 0 — otherwise the next cron tick marks them DEAD before
      // the client has had interval + grace to send its first pulse. Event
      // checks remain 0 (not fail-dead; last_seen only moves on a reported
      // event/pulse). ON CONFLICT deliberately never touches last_seen, so a
      // config refresh cannot mask a stale/dead service.
      const initialLastSeen = type === 'heartbeat' ? now : 0;

      if (monitor !== null) {
        await db
          .prepare(`
            INSERT INTO checks (
              id, project_id, name, display_name, type,
              interval, grace, threshold, cooldown, monitor,
              last_seen, status, failure_count, last_alert_at, last_message
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', 0, 0, NULL)
            ON CONFLICT (id) DO UPDATE SET
              display_name = ?,
              type = ?,
              interval = ?,
              grace = ?,
              threshold = ?,
              cooldown = ?,
              monitor = ?
          `)
          .bind(
            checkId,
            project_id,
            name,
            checkDisplayName || name,
            type,
            interval,
            grace,
            threshold,
            cooldown,
            monitor,
            initialLastSeen,
            checkDisplayName || name,
            type,
            interval,
            grace,
            threshold,
            cooldown,
            monitor
          )
          .run();
      } else {
        await db
          .prepare(`
            INSERT INTO checks (
              id, project_id, name, display_name, type,
              interval, grace, threshold, cooldown,
              last_seen, status, failure_count, last_alert_at, last_message
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', 0, 0, NULL)
            ON CONFLICT (id) DO UPDATE SET
              display_name = ?,
              type = ?,
              interval = ?,
              grace = ?,
              threshold = ?,
              cooldown = ?
          `)
          .bind(
            checkId,
            project_id,
            name,
            checkDisplayName || name,
            type,
            interval,
            grace,
            threshold,
            cooldown,
            initialLastSeen,
            checkDisplayName || name,
            type,
            interval,
            grace,
            threshold,
            cooldown
          )
          .run();
      }
      registered++;
      registeredNames.push(name);
    }

    // WD-02 replace-set: remove this project's checks absent from the
    // payload (and their logs). Per-row static deletes — dynamic IN lists
    // would violate the §B literal guard. Scoped to this project only.
    let checksDeleted = 0;
    if (replaceSet) {
      const existingChecks = await db
        .prepare('SELECT name FROM checks WHERE project_id = ?')
        .bind(project_id)
        .all<{ name: string }>();
      const keep = new Set(registeredNames);
      for (const row of existingChecks.results) {
        if (!keep.has(row.name)) {
          const removedId = `${project_id}:${row.name}`;
          await db.prepare('DELETE FROM logs WHERE check_id = ?').bind(removedId).run();
          await db.prepare('DELETE FROM checks WHERE id = ?').bind(removedId).run();
          checksDeleted++;
        }
      }
    }

    return c.json({
      success: true,
      project_id,
      message: replaceSet ? 'Configuration updated (replace-set)' : 'Configuration updated',
      checks_registered: registered,
      checks_deleted: checksDeleted,
    });
  } catch (error) {
    console.error('Config error:', error);
    return c.json({ error: 'Invalid request body' }, 400);
  }
});

/**
 * POST /api/pulse
 * Receive heartbeat pulse from a service
 */
api.post('/api/pulse', async (c) => {
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);

  const token = extractProjectToken(c);
  if (!token) {
    return c.json({ error: 'Missing Authorization header (use: Authorization: Bearer {token})' }, 401);
  }

  try {
    const body = await c.req.json<PulsePayload & { project_id?: string }>();
    const { project_id: projectIdFromBody, check_name, status = 'ok', message, latency } = body;

    if (!check_name) {
      return c.json({ error: 'Missing check_name' }, 400);
    }

    // Resolve the project: either verify token against the given project_id,
    // or look the project up by token directly.
    let project: Project | null;
    if (projectIdFromBody) {
      project = await db
        .prepare('SELECT * FROM projects WHERE id = ?')
        .bind(projectIdFromBody)
        .first<Project>();
      if (!project) {
        return c.json({ error: 'Invalid token for project' }, 403);
      }
      if (!timingSafeEqual(project.token, token)) {
        return c.json({ error: 'Invalid token for project' }, 403);
      }
    } else {
      project = await db
        .prepare('SELECT * FROM projects WHERE token = ?')
        .bind(token)
        .first<Project>();
      if (!project) {
        return c.json({ error: 'Invalid token' }, 403);
      }
    }

    const projectId = project.id;
    const checkId = `${projectId}:${check_name}`;

    // Get check
    const check = await db
      .prepare('SELECT * FROM checks WHERE id = ?')
      .bind(checkId)
      .first<Check>();

    if (!check) {
      return c.json({ error: 'Check not found. Register via /api/config first.' }, 404);
    }

    // Process the pulse result
    const newStatus: 'ok' | 'error' = status === 'error' ? 'error' : 'ok';
    const pulseMessage = message || (status === 'error' ? 'Service reported error' : 'Pulse received');

    await processCheckResult(
      db,
      check,
      project,
      newStatus,
      pulseMessage,
      latency ?? 0
    );

    return c.json({
      success: true,
      check_id: checkId,
      status: newStatus,
      timestamp: now,
    });
  } catch (error) {
    console.error('Pulse error:', error);
    return c.json({ error: 'Invalid request body' }, 400);
  }
});

/**
 * POST /api/maintenance/:projectId
 * Toggle maintenance mode for a project (requires the project token).
 *
 * Note: this endpoint was previously unauthenticated — anyone could mute
 * alerts for any project. It now uses the same token auth as /api/pulse.
 */
api.post('/api/maintenance/:projectId', async (c) => {
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);
  const projectId = c.req.param('projectId');

  const auth = await authenticateProject(c, projectId);
  if (auth instanceof Response) {
    return auth;
  }

  try {
    const body = await c.req.json<{ duration?: number; enabled?: boolean }>();
    const result = await setMaintenance(db, auth, body, now);

    return c.json({
      success: true,
      project_id: projectId,
      maintenance_mode: result.maintenance_mode,
      maintenance_until: result.maintenance_until,
    });
  } catch (error) {
    console.error('Maintenance error:', error);
    return c.json({ error: 'Invalid request' }, 400);
  }
});

/**
 * GET /api/status
 * Get all projects and their checks (public, read-only)
 */
api.get('/api/status', async (c) => {
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);

  try {
    const projectsResult = await db
      .prepare('SELECT * FROM projects ORDER BY display_name')
      .all<Project>();

    const projects = projectsResult.results;

    const checksResult = await db
      .prepare('SELECT * FROM checks ORDER BY project_id, name')
      .all<Check>();

    const checks = checksResult.results;

    // Public feed: never expose project tokens
    const projectsWithChecks = projects.map(({ token: _token, ...project }) => ({
      ...project,
      in_maintenance: project.maintenance_until > now,
      checks: checks
        .filter((check) => check.project_id === project.id)
        .map((check) => ({
          ...check,
          is_stale: check.type === 'heartbeat' && (check.last_seen + check.interval + check.grace) < now,
        })),
    }));

    return c.json({
      projects: projectsWithChecks,
      timestamp: now,
    });
  } catch (error) {
    console.error('Status error:', error);
    return c.json({ error: 'Failed to fetch status' }, 500);
  }
});

/**
 * GET /api/status/:projectId
 * Get status for a specific project (public, read-only)
 */
api.get('/api/status/:projectId', async (c) => {
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);
  const projectId = c.req.param('projectId');

  try {
    const project = await db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .bind(projectId)
      .first<Project>();

    if (!project) {
      return c.json({ error: 'Project not found' }, 404);
    }

    const checksResult = await db
      .prepare('SELECT * FROM checks WHERE project_id = ? ORDER BY name')
      .bind(projectId)
      .all<Check>();

    const checks = checksResult.results.map((check) => ({
      ...check,
      is_stale: check.type === 'heartbeat' && (check.last_seen + check.interval + check.grace) < now,
    }));

    return c.json({
      project: {
        // Public feed: never expose the project token
        ...(({ token: _token, ...rest }) => rest)(project),
        in_maintenance: project.maintenance_until > now,
      },
      checks,
      timestamp: now,
    });
  } catch (error) {
    console.error('Status error:', error);
    return c.json({ error: 'Failed to fetch status' }, 500);
  }
});

// ============================================================================
// GET /api/cf-usage — read-only usage feed for cross-project consumers
// (other repos' Claude Code / automation; see README). Static Bearer token
// (CF_USAGE_API_TOKEN), fail-closed constant-time compare. The response
// NEVER carries account ids, api tokens, or any resource ids — labels and
// names only (same source-level cutoff as the homepage pane).
// ============================================================================

interface ApiUsageMetric {
  metric: string;
  label: string;
  value: number;
  quota: number | null;
  pct: number | null;
  projected_eod: number | null;
}

/** Detail groups with resource ids stripped — ids (esp. KV namespace ids,
 *  32 bare hex) must never reach the response; names suffice. Pages rows
 *  carry no URL: the scriptName digits map to no project via any API
 *  (see cfResources.ts header) — any link would be fabricated. */
interface ApiResourceGroup {
  type: ResourceGroupType;
  title: string;
  items: Array<{
    name: string;
    metrics: Record<string, number>;
    /** Yesterday (UTC) — same keys as metrics; missing key = no usage. */
    metrics_yesterday: Record<string, number>;
  }>;
}
interface ApiResourceDetail {
  label: string;
  fetchedAt: number;
  groups: ApiResourceGroup[];
}
interface ApiUsageAccount {
  label: string;
  plan: string;
  last_polled_at: number;
  metrics: ApiUsageMetric[];
  /** Present only when detail=1 — null when the label stopped resolving
   *  between calls (disabled account mid-request). */
  detail?: ApiResourceDetail | null;
  /** Present only when detail=1 AND this account's detail fetch failed —
   *  one account's failure never fails the whole response. */
  detail_error?: string;
}

const toApiDetail = (detail: ResourceDetail): ApiResourceDetail => ({
  label: detail.label,
  fetchedAt: detail.fetchedAt,
  groups: detail.groups.map((g) => ({
    type: g.type,
    title: g.title,
    items: g.items.map((item) => ({
      name: item.name,
      metrics: item.metrics,
      metrics_yesterday: item.metrics_prev,
    })),
  })),
});

api.get('/api/cf-usage', async (c) => {
  // Fail-closed: unset secret, missing header, or mismatch → 401. An unset
  // secret must NEVER open the endpoint (timingSafeEqual on '' is false but
  // the !expected guard makes the intent explicit and unconditional).
  const expected = c.env.CF_USAGE_API_TOKEN ?? '';
  const token = extractProjectToken(c) ?? '';
  if (!expected || !token || !timingSafeEqual(expected, token)) {
    return c.json({ error: 'Unauthorized: valid Bearer token required (see README CF 用量 API)' }, 401);
  }

  let usage: CfUsageData;
  try {
    usage = await getTodayCfUsage(c.env.DB);
  } catch (error) {
    console.error('cf-usage API error:', error);
    return c.json({ error: 'Failed to load usage data' }, 500);
  }

  const labelFilter = c.req.query('account');
  if (labelFilter) {
    const filtered = usage.accounts.filter((a) => a.label === labelFilter);
    if (filtered.length === 0) {
      return c.json({ error: `Unknown account label: ${labelFilter}` }, 404);
    }
    usage = { ...usage, accounts: filtered };
  }

  const wantDetail = c.req.query('detail') === '1';
  const accounts: ApiUsageAccount[] = [];
  for (const card of usage.accounts) {
    const metrics: ApiUsageMetric[] = card.metrics.map((row) => {
      const quota = quotaFor(row.metric, card.plan);
      return {
        metric: row.metric,
        label: METRICS[row.metric]?.label ?? row.metric,
        value: row.value,
        quota: quota > 0 ? quota : null,
        pct: quota > 0 ? Math.round((row.value / quota) * 1000) / 10 : null,
        projected_eod: row.projected_eod,
      };
    });
    const entry: ApiUsageAccount = {
      label: card.label,
      plan: card.plan,
      last_polled_at: card.last_ok_at,
      metrics,
    };
    if (wantDetail) {
      entry.detail = null;
      try {
        // card.label (DB-sourced from cf_accounts), NEVER the ?account=
        // query param — that distinction IS this endpoint's cache-spray
        // defense: accountByLabelCache keys stay bounded by the operator's
        // DB label set, not by caller input. (The fragment route separately
        // caps its query label at 100 chars — dashboard.ts; no such cap is
        // needed here because no caller-controlled label reaches the cache.)
        const detail = await getResourceDetailByLabel(c.env.DB, card.label);
        entry.detail = detail ? toApiDetail(detail) : null;
      } catch (error) {
        // Bound upstream-controlled text entering the response — same 200-char
        // truncation as the fragment route's error panel (dashboard.ts).
        entry.detail_error = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      }
    }
    accounts.push(entry);
  }

  return c.json({
    generated_at: Math.floor(Date.now() / 1000),
    quota_reset: 'UTC 00:00 (Taipei 08:00)',
    accounts,
  });
});

export default api;
