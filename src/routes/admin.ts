// src/routes/admin.ts
// Admin dashboard routes. Every route here sits behind the Basic-Auth gate
// (see middleware/adminAuth.ts) — the token-auth public API lives in api.ts.

import { Hono, type MiddlewareHandler } from 'hono';
import { html, raw } from 'hono/html';
import type { AppBindings, Check, Project, Schedule } from '../types';
import { adminAuth } from '../middleware/adminAuth';
import { clampRange, escapeLikePattern, isValidAccountId, isValidProjectId } from '../lib/validate';
import { getAllSettings, updateEmailSettings, updateSlackSettings, updateSetting } from '../services/settings';
import { sendEmailAlert, sendSlackAlert, type AlertLevel } from '../services/alert';
import { setMaintenance } from '../services/maintenance';
import { pollCfUsage, type CfAccount } from '../services/cfUsage';
import { getResourceDetailByLabel, invalidateDetailCache, isPagesScriptName } from '../services/cfResources';
import { Layout } from '../views/layout';
import { AdminPage, type AdminCfData, type AdminProject, type CfUsageStateRow } from '../views/adminViews';
import { ErrorState } from '../views/dashboard';

const admin = new Hono<{ Bindings: AppBindings }>();

// All admin routes require Basic Auth (ADMIN_ACCOUNT + ADMIN_PASSWORD pair).
admin.use('*', adminAuth);

/**
 * WD-03 (docs/backlog.md): these endpoints speak htmx form-encoded.
 * parseBody() silently ignores a JSON body and "saves" empty values with a
 * 200 — the worst combination. Fail loud with 415 instead.
 */
const rejectJsonBody: MiddlewareHandler<{ Bindings: AppBindings }> = async (c, next) => {
  if ((c.req.header('Content-Type') ?? '').includes('application/json')) {
    return c.json(
      {
        error:
          'Admin endpoints accept form-encoded bodies only (application/x-www-form-urlencoded + X-Requested-With). A JSON body would silently save empty values — see docs/backlog.md WD-03.',
      },
      415,
    );
  }
  await next();
};

/**
 * GET /admin
 * Admin dashboard for managing settings, projects, and checks
 */
admin.get('/admin', async (c) => {
  const db = c.env.DB;

  try {
    // Get all settings
    const settings = await getAllSettings(db);

    // Get all projects
    const projectsResult = await db
      .prepare('SELECT * FROM projects ORDER BY display_name')
      .all<Project>();
    const projects = projectsResult.results;

    // Get all checks
    const checksResult = await db
      .prepare('SELECT * FROM checks ORDER BY project_id, name')
      .all<Check>();
    const checks = checksResult.results;

    // Group checks by project and calculate project status
    const projectsWithChecks: AdminProject[] = projects.map((project) => {
      const projectChecks = checks.filter((check) => check.project_id === project.id);
      // Calculate project status based on worst check status
      let projectStatus: 'ok' | 'error' | 'dead' = 'ok';
      for (const check of projectChecks) {
        if (check.status === 'dead') {
          projectStatus = 'dead';
          break;
        } else if (check.status === 'error' && projectStatus === 'ok') {
          projectStatus = 'error';
        }
      }
      return {
        ...project,
        checks: projectChecks,
        projectStatus,
      };
    });

    // CF usage monitor: accounts + today's snapshot (day_utc lead of the PK
    // keeps this a prefix scan, not a full-table read — idx_logs lesson).
    const cfAccountsResult = await db
      .prepare('SELECT * FROM cf_accounts ORDER BY label')
      .all<CfAccount>();
    const cfDayUtc = new Date().toISOString().slice(0, 10);
    const cfUsageResult = await db
      .prepare('SELECT account_id, metric, value, projected_eod, alerted_level FROM cf_usage_state WHERE day_utc = ?')
      .bind(cfDayUtc)
      .all<CfUsageStateRow>();
    const cf: AdminCfData = {
      accounts: cfAccountsResult.results,
      usageToday: cfUsageResult.results,
      dayUtc: cfDayUtc,
    };

    return c.html(Layout({ title: 'Admin - Watch-Dog Sentinel', content: AdminPage(settings, projects, projectsWithChecks, cf) }));
  } catch (error) {
    console.error('Admin error:', error);
    return c.html(
      Layout({ title: 'Admin - Watch-Dog Sentinel', content: ErrorState('Error loading admin', 'Unable to fetch data. Please try again.') })
    );
  }
});

/**
 * POST /admin/settings/slack
 * Save Slack settings. An empty api_token field keeps the stored token.
 */
admin.post('/admin/settings/slack', rejectJsonBody, async (c) => {
  const db = c.env.DB;

  try {
    const body = await c.req.parseBody();
    const {
      api_token,
      channel_critical,
      channel_success,
      channel_warning,
      channel_info,
      silence_period_seconds,
    } = body;

    // Update Slack settings and check for success
    const slackSuccess = await updateSlackSettings(db, {
      // Empty field = keep the existing token (the form never echoes it back)
      api_token: (api_token as string) || '',
      channel_critical: channel_critical as string,
      channel_success: channel_success as string,
      channel_warning: channel_warning as string,
      channel_info: channel_info as string,
    });

    if (!slackSuccess) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
          Failed to save Slack settings. Please try again.
        </div>
      `);
    }

    // Update silence period separately and check for success
    const silenceSuccess = await updateSetting(db, 'silence_period_seconds', silence_period_seconds as string);

    if (!silenceSuccess) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
          Failed to save silence period. Please try again.
        </div>
      `);
    }

    // Return success message with HTMX redirect
    return c.html(html`
      <div style="padding: 1rem; background: #2ecc71; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
        Settings saved successfully!
      </div>
      <script>htmx.trigger(document.body, 'reloadAdmin'); setTimeout(() => htmx.ajax('GET', '/admin', {target: 'body', swap: 'outerHTML'}), 500);</script>
    `);
  } catch (error) {
    console.error('Settings save error:', error);
    return c.html(html`
      <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
        Error saving settings. Please try again.
      </div>
    `);
  }
});

/**
 * POST /admin/settings/slack-test
 * Fire a test alert through the real alert chain (settings → Slack API) and
 * report delivery success/failure — closing the "unverified until a real
 * incident" gap. Level must be one the router actually maps to a channel.
 */
admin.post('/admin/settings/slack-test', rejectJsonBody, async (c) => {
  const db = c.env.DB;
  const body = await c.req.parseBody();
  const level = body.level as string;

  if (level !== 'critical' && level !== 'warning' && level !== 'recovery') {
    return c.json({ ok: false, error: 'invalid level (critical | warning | recovery)' }, 400);
  }

  const result = await sendSlackAlert(db, {
    checkId: 'admin:test-alert',
    projectName: 'Watch-Dog Admin',
    checkName: 'Test Alert',
    level: level as AlertLevel,
    title: `測試警報（${level}）`,
    message: '由管理界面發出的測試警報——驗證 Slack 路由設定，可安全忽略。',
    metadata: { Level: level, Source: '/admin → Settings → 測試警報' },
  });
  return c.json(result);
});

/** Cryptographically random project token (48 hex chars, same as openssl rand -hex 24). */
function generateProjectToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * GET /admin/generate-token
 * Random token for the New Project dialog's generate button.
 */
admin.get('/admin/generate-token', (c) => {
  return c.json({ token: generateProjectToken() });
});

/**
 * POST /admin/projects/:projectId/rotate-token
 * Rotate a project's token. The new value is shown exactly once (htmx
 * fragment into the modal container) — same reveal-once model as enroll.sh.
 */
admin.post('/admin/projects/:projectId/rotate-token', async (c) => {
  const db = c.env.DB;
  const projectId = c.req.param('projectId');

  const project = await db
    .prepare('SELECT id FROM projects WHERE id = ?')
    .bind(projectId)
    .first<Project>();
  if (!project) {
    return c.json({ error: 'Project not found' }, 404);
  }

  const token = generateProjectToken();
  await db.prepare('UPDATE projects SET token = ? WHERE id = ?').bind(token, projectId).run();

  return c.html(html`
<div x-data="{ open: true }" x-show="open" style="position: fixed; inset: 0; background: rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; z-index: 1000;">
  <div class="modal-dialog" @click.outside="closeModal()" style="background: #242424; padding: 2rem; border-radius: 0.5rem; max-width: 560px; width: 100%;">
    <h3>Token 已輪替 — ${projectId}</h3>
    <p>新 token（<strong>只顯示這一次</strong>）：</p>
    <p><code style="word-break: break-all;">${token}</code></p>
    <p><small>舊 token 已立即失效。請：① 更新 client 專案的 env／secrets；② 同步本機 <code>docs/tokens.local.md</code>（<code>scripts/enroll.sh</code> 的清單不會自動更新）。</small></p>
    <button type="button" class="outline secondary" @click="closeModal()">關閉</button>
  </div>
  <script>
    function closeModal() {
      const container = document.getElementById('modal-container');
      if (container) {
        container.innerHTML = '';
      }
    }
  </script>
</div>
  `);
});

/** Minimal shape of a logs row (written by services/logic.ts writeLog). */
interface LogRow {
  check_id: string;
  status: string;
  latency: number | null;
  message: string | null;
  created_at: number;
}

/**
 * GET /admin/logs?project=&check=&limit=
 * Recent pulse history (logs keep 7 days via cron). Returns a <tbody> fragment
 * for the htmx Logs tab. check_id is `${projectId}:${name}` — project filter
 * matches the `project:` prefix with the id escaped.
 */
admin.get('/admin/logs', async (c) => {
  const db = c.env.DB;
  const project = c.req.query('project') ?? '';
  const check = c.req.query('check') ?? '';
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 200);

  let rows: LogRow[];
  if (check) {
    rows = (await db
      .prepare('SELECT * FROM logs WHERE check_id = ? ORDER BY created_at DESC LIMIT ?')
      .bind(check, limit)
      .all<LogRow>()).results;
  } else if (project) {
    rows = (await db
      .prepare("SELECT * FROM logs WHERE check_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?")
      .bind(`${escapeLikePattern(project)}:%`, limit)
      .all<LogRow>()).results;
  } else {
    rows = (await db
      .prepare('SELECT * FROM logs ORDER BY created_at DESC LIMIT ?')
      .bind(limit)
      .all<LogRow>()).results;
  }

  return c.html(html`
<tbody>
  ${raw(rows.length === 0 ? html`<tr><td colspan="5" style="color:#888;">（沒有記錄——7 天保留期內無 pulse）</td></tr>` :
    rows.map((r) => html`
    <tr>
      <td>${new Date(r.created_at * 1000).toLocaleString()}</td>
      <td><code>${r.check_id}</code></td>
      <td><span class="status-badge ${r.status === 'ok' ? 'ok' : r.status === 'dead' ? 'dead' : 'error'}">${r.status}</span></td>
      <td>${r.latency ?? '—'}</td>
      <td>${r.message ?? ''}</td>
    </tr>`).join(''))}
</tbody>
  `);
});

/**
 * POST /admin/settings/email
 * Save email-king gateway settings. Empty api_token field keeps the stored
 * token (same masked contract as the Slack form).
 */
admin.post('/admin/settings/email', rejectJsonBody, async (c) => {
  const db = c.env.DB;

  try {
    const body = await c.req.parseBody();
    const success = await updateEmailSettings(db, {
      email_gateway_url: (body.email_gateway_url as string) || '',
      email_api_token: (body.email_api_token as string) || '',
      email_recipient: (body.email_recipient as string) || '',
    });

    if (!success) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
          Failed to save email settings. Please try again.
        </div>
      `);
    }

    return c.html(html`
      <div style="padding: 1rem; background: #2ecc71; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
        Email settings saved!（critical／recovery 警報將經 email-king gateway 寄出）
      </div>
      <script>setTimeout(() => htmx.ajax('GET', '/admin', {target: 'body', swap: 'outerHTML'}), 500);</script>
    `);
  } catch (error) {
    console.error('Email settings save error:', error);
    return c.html(html`
      <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
        Error saving email settings. Please try again.
      </div>
    `);
  }
});

/**
 * POST /admin/settings/email-test
 * Fire a test email through the configured email-king gateway and report
 * delivery success/failure (mirrors slack-test).
 */
admin.post('/admin/settings/email-test', async (c) => {
  const db = c.env.DB;
  const result = await sendEmailAlert(db, {
    checkId: 'admin:test-email',
    projectName: 'Watch-Dog Admin',
    checkName: 'Test Email',
    level: 'critical',
    title: '測試警報（email）',
    message: '由管理界面發出的測試郵件——驗證 email-king gateway 路由，可安全忽略。',
    metadata: { Source: '/admin → Settings → Test Email' },
  });
  return c.json(result);
});

/**
 * POST /admin/projects/:projectId/maintenance
 * Mute/unmute a project from the admin UI (same semantics as /api/maintenance).
 */
admin.post('/admin/projects/:projectId/maintenance', async (c) => {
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

    // Accept both form-encoded (htmx hx-vals) and JSON bodies
    let body: { enabled?: boolean | string; duration?: number | string } = {};
    try {
      body = await c.req.parseBody() as typeof body;
    } catch {
      body = await c.req.json< typeof body>();
    }

    const result = await setMaintenance(db, project, body, now);
    return c.json({ success: true, project_id: projectId, ...result });
  } catch (error) {
    console.error('Admin maintenance error:', error);
    return c.json({ error: 'Invalid request' }, 400);
  }
});

/**
 * DELETE /admin/projects/:projectId
 * Delete a project and all its checks
 */
admin.delete('/admin/projects/:projectId', async (c) => {
  const db = c.env.DB;
  const projectId = c.req.param('projectId');

  try {
    // Delete all checks for this project first
    await db.prepare('DELETE FROM checks WHERE project_id = ?').bind(projectId).run();

    // Delete the project
    const projectResult = await db.prepare('DELETE FROM projects WHERE id = ?').bind(projectId).run();

    // Also delete logs for this project's checks. Legacy project ids may
    // contain LIKE wildcards, so escape the id portion — but keep the
    // trailing `%` as the intentional wildcard. Anchoring on `project:`
    // avoids matching sibling projects (e.g. "svc" vs "svc-2").
    const logPattern = `${escapeLikePattern(projectId)}:%`;
    await db
      .prepare("DELETE FROM logs WHERE check_id LIKE ? ESCAPE '\\'")
      .bind(logPattern)
      .run();

    // Verify that the project was actually deleted
    if (!projectResult.success || projectResult.meta.changes === 0) {
      return c.json({ error: 'Project not found or already deleted' }, 404);
    }

    // Return JSON with custom header for HTMX to handle redirect
    c.header('X-Deleted', 'true');
    return c.json({ success: true, project_id: projectId });
  } catch (error) {
    console.error('Project delete error:', error);
    return c.json({ error: 'Failed to delete project' }, 500);
  }
});

/**
 * DELETE /admin/checks/:checkId
 * Delete a single check
 */
admin.delete('/admin/checks/:checkId', async (c) => {
  const db = c.env.DB;
  const checkId = c.req.param('checkId');

  try {
    // Delete the check
    const checkResult = await db.prepare('DELETE FROM checks WHERE id = ?').bind(checkId).run();

    // Delete logs for this check
    await db.prepare('DELETE FROM logs WHERE check_id = ?').bind(checkId).run();

    // Verify that the check was actually deleted
    if (!checkResult.success || checkResult.meta.changes === 0) {
      return c.json({ error: 'Check not found or already deleted' }, 404);
    }

    // Return JSON with custom header for HTMX to handle redirect
    c.header('X-Deleted', 'true');
    return c.json({ success: true, check_id: checkId });
  } catch (error) {
    console.error('Check delete error:', error);
    return c.json({ error: 'Failed to delete check' }, 500);
  }
});

/**
 * POST /admin/checks/:checkId/toggle
 * Toggle monitor status for a check
 */
admin.post('/admin/checks/:checkId/toggle', rejectJsonBody, async (c) => {
  const db = c.env.DB;
  const checkId = c.req.param('checkId');

  try {
    const body = await c.req.parseBody();
    const monitorValue = body.monitor as string | number;
    const monitor = monitorValue === '1' || monitorValue === 1 ? 1 : 0;

    await db.prepare('UPDATE checks SET monitor = ? WHERE id = ?').bind(monitor, checkId).run();

    return c.json({ success: true, check_id: checkId, monitor });
  } catch (error) {
    console.error('Check toggle error:', error);
    return c.json({ error: 'Failed to toggle check' }, 500);
  }
});

/**
 * GET /admin/checks/:checkId/edit
 * Show edit form for a check
 */
admin.get('/admin/checks/:checkId/edit', async (c) => {
  const db = c.env.DB;
  const checkId = c.req.param('checkId');

  try {
    const check = await db
      .prepare('SELECT * FROM checks WHERE id = ?')
      .bind(checkId)
      .first<Check>();

    if (!check) {
      return c.html(html`<div>Check not found</div>`);
    }

    return c.html(html`
<div x-data="{ open: true }" x-show="open" style="position: fixed; inset: 0; background: rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; z-index: 1000;">
  <div @click.outside="closeModal()" style="background: #242424; padding: 2rem; border-radius: 0.5rem; max-width: 500px; width: 100%;">
    <h3>Edit Check</h3>
    <form hx-post="/admin/checks/${checkId}" hx-target="body" hx-swap="outerHTML">
      <label>
        Display Name
        <input type="text" name="display_name" value="${check.display_name || check.name}" required />
      </label>
      <label>
        Type
        <select name="type">
          <option value="heartbeat" ${check.type === 'heartbeat' ? 'selected' : ''}>Heartbeat</option>
          <option value="event" ${check.type === 'event' ? 'selected' : ''}>Event</option>
        </select>
      </label>
      <label>
        Interval (seconds)
        <input type="number" name="interval" value="${check.interval}" min="10" max="604800" ${check.type === 'event' ? 'disabled' : ''} />
      </label>
      <label>
        Grace Period (seconds)
        <input type="number" name="grace" value="${check.grace}" min="0" max="3600" />
      </label>
      <label>
        Threshold (consecutive failures)
        <input type="number" name="threshold" value="${check.threshold}" min="1" max="1" readonly />
      </label>
      <label>
        Cooldown (seconds between alerts)
        <input type="number" name="cooldown" value="${check.cooldown}" min="0" max="900" />
      </label>
      <div style="display: flex; gap: 0.5rem; margin-top: 1rem;">
        <button type="submit" class="primary">Save</button>
        <button type="button" class="outline secondary" @click="closeModal()">Cancel</button>
      </div>
    </form>
  </div>
  <script>
    function closeModal() {
      const container = document.getElementById('modal-container');
      if (container) {
        container.innerHTML = '';
      }
    }
  </script>
</div>
    `);
  } catch (error) {
    console.error('Check edit error:', error);
    return c.html(html`<div>Error loading check</div>`);
  }
});

/**
 * POST /admin/checks/:checkId
 * Update a check
 */
admin.post('/admin/checks/:checkId', rejectJsonBody, async (c) => {
  const db = c.env.DB;
  const checkId = c.req.param('checkId');

  try {
    const body = await c.req.parseBody();
    const {
      display_name,
      type,
      interval,
      grace,
      threshold,
      cooldown,
    } = body;

    // Parse and validate numeric inputs — clampRange (min+max), never
    // clampInt (its 3rd arg is only a non-numeric fallback). Empty/invalid
    // form fields fall back to the documented defaults.
    const parsedInterval = clampRange(interval || undefined, 10, 604800, 300);
    const parsedGrace = clampRange(grace || undefined, 0, 3600, 60);
    const parsedThreshold = clampRange(threshold || undefined, 1, 1, 1);
    const parsedCooldown = clampRange(cooldown || undefined, 0, 900, 900);

    // Validate type
    const validType = type === 'heartbeat' || type === 'event' ? type : 'heartbeat';

    await db.prepare(`
      UPDATE checks SET
        display_name = ?,
        type = ?,
        interval = ?,
        grace = ?,
        threshold = ?,
        cooldown = ?
      WHERE id = ?
    `).bind(
      display_name,
      validType,
      parsedInterval,
      parsedGrace,
      parsedThreshold,
      parsedCooldown,
      checkId
    ).run();

    // Redirect back to admin page
    return c.redirect('/admin');
  } catch (error) {
    console.error('Check update error:', error);
    return c.html(html`<div>Error updating check</div>`);
  }
});

/**
 * POST /admin/projects/new-dialog
 * Show new project form dialog
 */
admin.post('/admin/projects/new-dialog', async (c) => {
  return c.html(html`
<div x-data="{ open: true }" x-show="open" style="position: fixed; inset: 0; background: rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; z-index: 1000;">
  <div class="modal-dialog" @click.outside="closeModal()" style="background: #242424; padding: 2rem; border-radius: 0.5rem; max-width: 500px; width: 100%; max-height: 90vh; overflow-y: auto;">
    <h3>New Project</h3>
    <form hx-post="/admin/projects/new" hx-target="body" hx-swap="outerHTML">
      <label>
        Project ID
        <input type="text" name="project_id" placeholder="my-service" required pattern="[a-z0-9-]+" />
        <small>Lowercase letters, numbers, and hyphens only</small>
      </label>
      <label>
        Display Name
        <input type="text" name="display_name" placeholder="My Service" required />
      </label>
      <label>
        Token
        <div style="display:flex; gap:0.5rem;">
          <input type="text" name="token" id="new-project-token" placeholder="按「產生」或自貼" required minlength="16" style="flex:1;" />
          <button
            type="button"
            class="outline secondary"
            hx-get="/admin/generate-token"
            hx-on::after-request="document.getElementById('new-project-token').value = event.detail.xhr.responseJSON.token"
          >🎲 產生</button>
        </div>
        <small>At least 16 characters（產生 = 48 hex，與 scripts/enroll.sh 同款）</small>
      </label>
      <div style="display: flex; gap: 0.5rem; margin-top: 1rem;">
        <button type="submit" class="primary">Create</button>
        <button type="button" class="outline secondary" @click="closeModal()">Cancel</button>
      </div>
    </form>
  </div>
  <script>
    function closeModal() {
      const container = document.getElementById('modal-container');
      if (container) {
        container.innerHTML = '';
      }
    }
  </script>
</div>
  `);
});

/**
 * POST /admin/projects/new
 * Create a new project
 */
admin.post('/admin/projects/new', rejectJsonBody, async (c) => {
  const db = c.env.DB;
  const now = Math.floor(Date.now() / 1000);

  try {
    const body = await c.req.parseBody();
    const {
      project_id,
      display_name,
      token,
    } = body;

    // Validate required fields
    if (!project_id || !display_name || !token) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem;">
          Missing required fields
        </div>
      `);
    }

    // Project ids are interpolated into URLs, HTML attributes and check ids —
    // constrain the charset server-side (the form's pattern attribute is
    // client-side only and trivially bypassed).
    if (!isValidProjectId(project_id)) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem;">
          Invalid Project ID: use 1-63 chars of lowercase letters, numbers or hyphens (must start with a letter or number)
        </div>
      `);
    }

    // Check if project already exists
    const existing = await db
      .prepare('SELECT id FROM projects WHERE id = ?')
      .bind(project_id)
      .first();

    if (existing) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem;">
          Project ID already exists
        </div>
      `);
    }

    // Server-side token strength (TODO-REVIEW #17): the form's minlength is
    // client-side only; the project token is the check's identity (pulse
    // resolves projects BY token), so it must not be guessable.
    if ((token as string).length < 16) {
      return c.html(html`
        <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem;">
          Token must be at least 16 characters (e.g. openssl rand -hex 24)
        </div>
      `);
    }

    // Create the project — and nothing else (WD-01): the old code attached
    // a `self` heartbeat check that clients never pulse, scheduling a DEAD
    // false alarm for every newly enrolled service. A project's checks are
    // exactly what its client declares via PUT /api/config.
    await db.prepare(`
      INSERT INTO projects (id, token, display_name, maintenance_until, created_at)
      VALUES (?, ?, ?, 0, ?)
    `).bind(
      project_id,
      token,
      display_name,
      now
    ).run();

    // Redirect to admin page
    return c.redirect('/admin');
  } catch (error) {
    console.error('Project create error:', error);
    return c.html(html`
      <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem;">
        Error creating project
      </div>
    `);
  }
});

// ============================================================================
// CF usage monitor (2026-09-11) — accounts CRUD + manual poll trigger.
// Token model: account-scoped Analytics-Read tokens stored in cf_accounts
// (same D1-single-truth model as the Slack/email tokens, NOT Worker secrets).
// The token value is never echoed back — masked display + empty-field-keeps.
// ============================================================================

/** Inline red banner for htmx form responses (settings-save idiom). */
const cfRedFragment = (msg: string) => html`
  <div style="padding: 1rem; background: #e74c3c; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
    ${msg}
  </div>
`;

/**
 * POST /admin/cf-usage/accounts
 * Create or update a monitored CF account. Empty api_token on update keeps
 * the stored token (masked contract, same as Slack/email settings).
 */
admin.post('/admin/cf-usage/accounts', rejectJsonBody, async (c) => {
  const db = c.env.DB;

  try {
    const body = await c.req.parseBody();
    const accountId = body.account_id as string;
    const label = ((body.label as string) ?? '').trim();
    const token = ((body.api_token as string) ?? '').trim();
    const plan = body.plan as string;

    if (!isValidAccountId(accountId)) {
      return c.html(cfRedFragment('Invalid Account ID：應為 32 位十六進位字串（CF account tag）'));
    }
    if (!label) {
      return c.html(cfRedFragment('Label 必填'));
    }
    if (plan !== 'free' && plan !== 'paid') {
      return c.html(cfRedFragment('Plan 必須是 free 或 paid'));
    }
    // Label is the account's public identity (homepage cards, /api/cf-usage
    // grouping, detail fragment lookup) — duplicates merge two accounts into
    // one card with interleaved metrics. Server-side uniqueness check
    // (TODO #21; self-excluded so re-saving an account's own label passes).
    const labelTaken = await db
      .prepare('SELECT 1 FROM cf_accounts WHERE label = ? AND account_id != ?')
      .bind(label, accountId)
      .first();
    if (labelTaken) {
      return c.html(cfRedFragment(`Label「${label}」已被其他帳號使用——label 是身分識別，務必唯一`));
    }

    const existing = await db
      .prepare('SELECT api_token FROM cf_accounts WHERE account_id = ?')
      .bind(accountId)
      .first<{ api_token: string }>();
    if (!existing && token.length < 40) {
      return c.html(cfRedFragment('建立帳號時 API Token 必填（CF API token 通常 ≥40 字元）'));
    }
    if (token && token.length < 40) {
      return c.html(cfRedFragment('API Token 太短（CF API token 通常 ≥40 字元）'));
    }
    // Empty field on update = keep the stored token (the form never echoes it).
    const effectiveToken = existing && token === '' ? existing.api_token : token;

    await db.prepare(`
      INSERT INTO cf_accounts (account_id, label, api_token, plan)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET
        label = excluded.label,
        api_token = excluded.api_token,
        plan = excluded.plan
    `).bind(accountId, label, effectiveToken, plan).run();

    return c.html(html`
      <div style="padding: 1rem; background: #2ecc71; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">
        帳號已儲存——按「▶ 立即輪詢」驗證 token（該帳號應出現在 polled 且不在 failures）。
      </div>
      <script>setTimeout(() => htmx.ajax('GET', '/admin', {target: 'body', swap: 'outerHTML'}), 500);</script>
    `);
  } catch (error) {
    console.error('CF account save error:', error);
    return c.html(cfRedFragment('Error saving CF account. Please try again.'));
  }
});

/**
 * GET /admin/cf-usage/accounts/:accountId/edit
 * Edit modal (check-edit idiom). api_token field is empty with a masked
 * placeholder — submitting empty keeps the stored token.
 */
admin.get('/admin/cf-usage/accounts/:accountId/edit', async (c) => {
  const db = c.env.DB;
  const accountId = c.req.param('accountId');

  const account = await db
    .prepare('SELECT * FROM cf_accounts WHERE account_id = ?')
    .bind(accountId)
    .first<CfAccount>();

  if (!account) {
    return c.html(html`<div>Account not found</div>`);
  }

  return c.html(html`
<div x-data="{ open: true }" x-show="open" style="position: fixed; inset: 0; background: rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; z-index: 1000;">
  <div class="modal-dialog" @click.outside="closeModal()" style="background: #242424; padding: 2rem; border-radius: 0.5rem; max-width: 500px; width: 100%;">
    <h3>Edit CF Account</h3>
    <form hx-post="/admin/cf-usage/accounts" hx-swap="outerHTML">
      <label>
        Account ID
        <input type="text" value="${account.account_id}" disabled />
        <input type="hidden" name="account_id" value="${account.account_id}" />
      </label>
      <label>
        Label
        <input type="text" name="label" value="${account.label}" required />
      </label>
      <label>
        API Token（Analytics Read）
        <input
          type="text"
          name="api_token"
          value=""
          autocomplete="off"
          placeholder="${account.api_token ? `留空 = 保留現有 token（••••••••${account.api_token.slice(-4)}）` : '貼上 token'}"
        />
        <small>輪替 token 就貼新值；留空 = 不動</small>
      </label>
      <label>
        Plan
        <select name="plan">
          <option value="free" ${account.plan === 'free' ? 'selected' : ''}>free</option>
          <option value="paid" ${account.plan !== 'free' ? 'selected' : ''}>paid</option>
        </select>
      </label>
      <div style="display: flex; gap: 0.5rem; margin-top: 1rem;">
        <button type="submit" class="primary">Save</button>
        <button type="button" class="outline secondary" @click="closeModal()">Cancel</button>
      </div>
    </form>
  </div>
  <script>
    function closeModal() {
      const container = document.getElementById('modal-container');
      if (container) {
        container.innerHTML = '';
      }
    }
  </script>
</div>
  `);
});

/**
 * POST /admin/cf-usage/accounts/:accountId/toggle
 * Enable/disable polling (checks monitor-toggle idiom: disabled = no fetch,
 * no alerts, history retained).
 */
admin.post('/admin/cf-usage/accounts/:accountId/toggle', rejectJsonBody, async (c) => {
  const db = c.env.DB;
  const accountId = c.req.param('accountId');

  try {
    const body = await c.req.parseBody();
    const enabledValue = body.enabled as string | number;
    const enabled = enabledValue === '1' || enabledValue === 1 ? 1 : 0;

    await db
      .prepare('UPDATE cf_accounts SET enabled = ? WHERE account_id = ?')
      .bind(enabled, accountId)
      .run();

    return c.json({ success: true, account_id: accountId, enabled });
  } catch (error) {
    console.error('CF account toggle error:', error);
    return c.json({ error: 'Failed to toggle CF account' }, 500);
  }
});

/**
 * DELETE /admin/cf-usage/accounts/:accountId
 * Delete an account and its usage-state rows (project-delete idiom: cascade
 * children first, X-Deleted header drives the htmx redirect).
 */
admin.delete('/admin/cf-usage/accounts/:accountId', async (c) => {
  const db = c.env.DB;
  const accountId = c.req.param('accountId');

  try {
    await db.prepare('DELETE FROM cf_usage_state WHERE account_id = ?').bind(accountId).run();

    const accountResult = await db
      .prepare('DELETE FROM cf_accounts WHERE account_id = ?')
      .bind(accountId)
      .run();

    if (!accountResult.success || accountResult.meta.changes === 0) {
      return c.json({ error: 'Account not found or already deleted' }, 404);
    }

    c.header('X-Deleted', 'true');
    return c.json({ success: true, account_id: accountId });
  } catch (error) {
    console.error('CF account delete error:', error);
    return c.json({ error: 'Failed to delete CF account' }, 500);
  }
});

/**
 * POST /admin/cf-usage/run
 * Poll all enabled accounts right now and return the summary JSON
 * (slack-test idiom) — the operator's per-account token verification tool
 * during onboarding. Alert dispatch is exactly-once (CAS claims), so a
 * manual run can never double-send.
 */
admin.post('/admin/cf-usage/run', async (c) => {
  try {
    const summary = await pollCfUsage(c.env.DB);
    return c.json(summary);
  } catch (error) {
    console.error('CF usage run error:', error);
    return c.json({ error: 'Poll failed', detail: error instanceof Error ? error.message : String(error) }, 500);
  }
});

// ============================================================================
// Pages manual aliases (2026-09-14) — CF analytics exposes only internal
// scriptNames (`pages-worker--<digits>-<env>`) with NO API mapping to the
// project (verified across four API surfaces, see cfResources.ts header).
// The operator names each row ONCE here, identifying projects by matching
// this panel's today/yesterday request counts against each project's
// Functions numbers in the CF dashboard. Stored in cf_resource_names
// (type='pages', resource_id = raw scriptName) — the daily d1/kv
// replace-set refresh never touches pages rows.
// ============================================================================

/** Modal panel listing the account's Pages rows (near-two-day window from
 *  the shared detail cache) with a per-row alias form. Shared by GET
 *  (open) and POST (save → re-render) so a save refreshes in place. */
async function renderPagesAliasPanel(db: AppBindings['DB'], accountId: string, savedNote = ''): Promise<string> {
  const account = await db
    .prepare('SELECT * FROM cf_accounts WHERE account_id = ?')
    .bind(accountId)
    .first<CfAccount>();
  if (!account) return html`<div>Account not found</div>`.toString();

  const aliasRows = await db
    .prepare("SELECT resource_id, name FROM cf_resource_names WHERE account_id = ? AND resource_type = 'pages'")
    .bind(accountId)
    .all<{ resource_id: string; name: string }>();
  const aliases = new Map((aliasRows.results ?? []).map((r) => [r.resource_id, r.name]));

  let rowsHtml: string;
  try {
    const detail = await getResourceDetailByLabel(db, account.label);
    const pages = detail?.groups.find((g) => g.type === 'pages');
    if (!detail || !pages || pages.items.length === 0) {
      rowsHtml = html`<p style="color: #888;">近兩日無 Pages Functions 用量——有請求後再回來命名。</p>`.toString();
    } else {
      rowsHtml = raw(pages.items
        .map((item) => {
          const alias = aliases.get(item.id) ?? '';
          const today = (item.metrics.pages_requests ?? 0).toLocaleString();
          const yesterday = (item.metrics_prev.pages_requests ?? 0).toLocaleString();
          return html`
            <tr>
              <td><code style="font-size: 0.75rem;">${item.id}</code></td>
              <td>${today} / ${yesterday}</td>
              <td>
                <form
                  hx-post="/admin/cf-usage/accounts/${accountId}/pages-aliases"
                  hx-target="#modal-container"
                  hx-swap="innerHTML"
                  style="display: flex; gap: 0.5rem; align-items: center;"
                >
                  <input type="hidden" name="script_name" value="${item.id}" />
                  <input
                    type="text"
                    name="alias"
                    value="${alias}"
                    placeholder="專案名（如 photo-web）"
                    maxlength="100"
                    style="flex: 1; min-width: 140px;"
                  />
                  <button type="submit" class="primary" style="font-size: 0.75rem;">儲存</button>
                </form>
              </td>
            </tr>`.toString();
        })
        .join(''));
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    rowsHtml = html`<p style="color: #e74c3c;">資源明細載入失敗：${msg.slice(0, 200)}</p>`.toString();
  }

  return html`
<div x-data="{ open: true }" x-show="open" style="position: fixed; inset: 0; background: rgba(0,0,0,0.8); display: flex; align-items: center; justify-content: center; z-index: 1000;">
  <div class="modal-dialog" style="background: #242424; padding: 2rem; border-radius: 0.5rem; max-width: 640px; width: 100%; max-height: 85vh; overflow-y: auto;">
    <h3>Pages 專案命名 — ${account.label}</h3>
    <p><small>
      CF 的 API 無法把內部編號（pages-worker--…）反查回專案名（已實測四個 API 面），所以由你命名一次、永久生效。
      對照方式：開 CF dashboard → Workers &amp; Pages → 各 Pages 專案的 Functions 請求數字，和下表的「今天 / 昨天」比對（數字很好認），把專案名填進去。
      儲存後首頁明細即刻顯示你取的名字；清空再儲存＝回復 #編號顯示。
    </small></p>
    ${savedNote ? html`<div style="padding: 0.75rem; background: #2ecc71; color: white; border-radius: 0.5rem; margin-bottom: 1rem;">${savedNote}</div>` : ''}
    <div style="overflow-x: auto;">
      <table class="checks-table striped" style="font-size: 0.8rem; width: 100%;">
        <thead>
          <tr><th>內部 scriptName</th><th>今天 / 昨天請求</th><th>專案名（別名）</th></tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    <div style="margin-top: 1rem; text-align: right;">
      <button type="button" class="outline secondary" @click="closeModal()">關閉</button>
    </div>
  </div>
  <script>
    function closeModal() {
      const container = document.getElementById('modal-container');
      if (container) {
        container.innerHTML = '';
      }
    }
  </script>
</div>
  `.toString();
}

/**
 * GET /admin/cf-usage/accounts/:accountId/pages-aliases
 * Open the Pages manual-alias modal (edit-modal idiom).
 */
admin.get('/admin/cf-usage/accounts/:accountId/pages-aliases', async (c) => {
  return c.html(await renderPagesAliasPanel(c.env.DB, c.req.param('accountId')));
});

/**
 * POST /admin/cf-usage/accounts/:accountId/pages-aliases
 * Save (upsert) or clear (empty alias → DELETE) one scriptName's alias,
 * drop the account's detail cache so the homepage fragment shows the new
 * name on its next request, and re-render the panel in place.
 */
admin.post('/admin/cf-usage/accounts/:accountId/pages-aliases', rejectJsonBody, async (c) => {
  const db = c.env.DB;
  const accountId = c.req.param('accountId');

  try {
    const body = await c.req.parseBody();
    const scriptName = ((body.script_name as string) ?? '').trim();
    const alias = ((body.alias as string) ?? '').trim();

    if (!isPagesScriptName(scriptName)) {
      return c.html(cfRedFragment('script_name 格式錯誤——應為 pages-worker--<數字>-production|preview'));
    }
    if (alias.length > 100) {
      return c.html(cfRedFragment('別名過長（上限 100 字）'));
    }
    const account = await db
      .prepare('SELECT 1 FROM cf_accounts WHERE account_id = ?')
      .bind(accountId)
      .first();
    if (!account) {
      return c.html(cfRedFragment('帳號不存在'));
    }

    if (alias === '') {
      await db
        .prepare("DELETE FROM cf_resource_names WHERE account_id = ? AND resource_type = 'pages' AND resource_id = ?")
        .bind(accountId, scriptName)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO cf_resource_names (account_id, resource_type, resource_id, name, updated_at)
           VALUES (?, 'pages', ?, ?, ?)
           ON CONFLICT(account_id, resource_type, resource_id) DO UPDATE SET
             name = excluded.name, updated_at = excluded.updated_at`
        )
        .bind(accountId, scriptName, alias, Math.floor(Date.now() / 1000))
        .run();
    }
    invalidateDetailCache(accountId);

    const note = alias === ''
      ? `已清除 ${scriptName} 的別名——明細回復 #編號顯示。`
      : `已儲存「${alias}」——首頁明細下一輪請求即顯示。`;
    return c.html(await renderPagesAliasPanel(db, accountId, note));
  } catch (error) {
    console.error('Pages alias save error:', error);
    return c.html(cfRedFragment('Error saving Pages alias. Please try again.'));
  }
});

/**
 * GET /admin/schedules — scheduler-hub overview. READ-ONLY by design
 * (operator decision 2026-10-19): there is intentionally no admin write
 * path for schedules. The secret column is never selected.
 */
admin.get('/admin/schedules', async (c) => {
  const rows = await c.env.DB
    .prepare(
      `SELECT id, project_id, name, callback_url, interval_minutes, retry_count,
              alert_after_failures, next_run_at, last_run_at, last_status,
              consecutive_failures, paused, created_at
       FROM schedules ORDER BY project_id, name`
    )
    .all<Omit<Schedule, 'secret'>>();
  return c.json({ schedules: rows.results, count: rows.results.length });
});

export default admin;
