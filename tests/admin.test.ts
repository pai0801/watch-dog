// tests/admin.test.ts
// Admin gate tests: Basic Auth, CSRF header requirement, token masking,
// and the destructive endpoints sitting behind the gate.

import { beforeEach, describe, expect, it } from 'vitest';
import { SELF } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { network } from './network';
import { resetResourceCaches } from '../src/services/cfResources';
import {
  DB,
  getCheck,
  getCfAccount,
  getProject,
  getSetting,
  getUsageState,
  resetDb,
  seedCfAccount,
  seedCheck,
  seedProject,
  seedResourceName,
  setEmailSettings,
  setSetting,
  setSlackSettings,
  TEST_CF,
  TEST_EMAIL,
  TEST_SLACK,
  useRestNameDefaults,
} from './utils';

const ADMIN_ACCOUNT = 'test-admin';
const ADMIN_PASSWORD = 'test-admin-token';
const basic = (password: string, account: string = ADMIN_ACCOUNT) =>
  `Basic ${btoa(`${account}:${password}`)}`;
const XHR = { 'X-Requested-With': 'XMLHttpRequest' };

beforeEach(async () => {
  await resetDb();
  // The run-endpoint test triggers the name-refresh hook — REST defaults
  // keep those fetches off the real network.
  useRestNameDefaults();
});

describe('GET /admin — Basic Auth gate', () => {
  it('rejects unauthenticated access with a WWW-Authenticate challenge', async () => {
    const res = await SELF.fetch('http://localhost/admin');
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('Basic realm="watch-dog-admin"');
  });

  it('rejects a wrong password', async () => {
    const res = await SELF.fetch('http://localhost/admin', {
      headers: { Authorization: basic('wrong-password') },
    });
    expect(res.status).toBe(401);
  });

  it('accepts the correct account + password pair', async () => {
    const res = await SELF.fetch('http://localhost/admin', {
      headers: { Authorization: basic(ADMIN_PASSWORD) },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Admin Dashboard');
  });

  it('rejects the correct password with a wrong username (401)', async () => {
    const res = await SELF.fetch('http://localhost/admin', {
      headers: { Authorization: basic(ADMIN_PASSWORD, 'intruder') },
    });
    expect(res.status).toBe(401);
  });

  it('never echoes the stored Slack token into the page', async () => {
    await setSetting('slack_api_token', TEST_SLACK.api_token);
    await setSetting('slack_channel_critical', TEST_SLACK.channel_critical);

    const res = await SELF.fetch('http://localhost/admin', {
      headers: { Authorization: basic(ADMIN_PASSWORD) },
    });
    const html = await res.text();

    expect(html).not.toContain(TEST_SLACK.api_token); // full secret must not appear
    expect(html).toContain('••••••••1234'); // masked hint instead
    expect(html).toContain(TEST_SLACK.channel_critical); // non-secrets still prefilled
  });
});

describe('admin mutations — CSRF guard', () => {
  it('blocks mutating requests without an XHR marker header (even with auth)', async () => {
    const res = await SELF.fetch('http://localhost/admin/settings/slack', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'channel_critical=C_NEW',
    });
    expect(res.status).toBe(403);
  });

  it('blocks mutations without auth even with the header', async () => {
    const res = await SELF.fetch('http://localhost/admin/settings/slack', {
      method: 'POST',
      headers: { ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'channel_critical=C_NEW',
    });
    expect(res.status).toBe(401);
  });
});

describe('POST /admin/settings/slack', () => {
  it('saves settings and keeps the stored token when the field is empty', async () => {
    await setSetting('slack_api_token', TEST_SLACK.api_token);

    const res = await SELF.fetch('http://localhost/admin/settings/slack', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'api_token=&channel_critical=C_NEW&channel_success=C_S&channel_warning=C_W&channel_info=C_I&silence_period_seconds=1800',
    });
    expect(res.status).toBe(200);

    expect(await getSetting('slack_api_token')).toBe(TEST_SLACK.api_token); // untouched
    expect(await getSetting('slack_channel_critical')).toBe('C_NEW');
    expect(await getSetting('silence_period_seconds')).toBe('1800');
  });

  it('rotates the token when a new value is submitted', async () => {
    await setSetting('slack_api_token', TEST_SLACK.api_token);

    const res = await SELF.fetch('http://localhost/admin/settings/slack', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'api_token=xoxb-rotated-9999&channel_critical=C&channel_success=C&channel_warning=C&channel_info=C&silence_period_seconds=3600',
    });
    expect(res.status).toBe(200);
    expect(await getSetting('slack_api_token')).toBe('xoxb-rotated-9999');
  });
});

describe('admin project/check management', () => {
  beforeEach(async () => {
    await seedProject({ id: 'svc', token: 'tok-1234567890' });
    await seedCheck('svc', { id: 'svc:health', name: 'health' });
  });

  it('DELETE /admin/projects/:id requires the XHR marker (CSRF guard covers destructive verbs)', async () => {
    const res = await SELF.fetch('http://localhost/admin/projects/svc', {
      method: 'DELETE',
      headers: { Authorization: basic(ADMIN_PASSWORD) }, // no X-Requested-With
    });
    expect(res.status).toBe(403);
    expect(await getProject('svc')).not.toBeNull(); // nothing was deleted
  });

  it('DELETE /admin/projects/:id removes the project, checks and logs', async () => {
    await DB.prepare("INSERT INTO logs (check_id, status, created_at) VALUES ('svc:health', 'ok', 0)").run();

    const res = await SELF.fetch('http://localhost/admin/projects/svc', {
      method: 'DELETE',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Deleted')).toBe('true');

    expect(await getProject('svc')).toBeNull();
    const logs = await DB.prepare("SELECT COUNT(*) AS n FROM logs WHERE check_id LIKE 'svc:%'").first<{ n: number }>();
    expect(logs?.n).toBe(0);
  });

  it('DELETE /admin/checks/:id removes a single check', async () => {
    const res = await SELF.fetch('http://localhost/admin/checks/svc:health', {
      method: 'DELETE',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR },
    });
    expect(res.status).toBe(200);
    expect(await DB.prepare('SELECT * FROM checks WHERE id = ?').bind('svc:health').first()).toBeNull();
    expect(await getProject('svc')).not.toBeNull(); // project survives
  });

  it('POST /admin/checks/:id clamps bounds (long interval kept, threshold pinned)', async () => {
    const res = await SELF.fetch('http://localhost/admin/checks/svc:health', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'display_name=Health&type=heartbeat&interval=600&grace=99999&threshold=3&cooldown=99999',
    });
    expect(res.status).toBe(200); // redirect followed back to /admin

    const row = await getCheck('svc:health');
    expect(row?.interval).toBe(600); // long interval preserved verbatim
    expect(row?.grace).toBe(3600); // maximised, not unbounded
    expect(row?.threshold).toBe(1); // fixed 1–1
    expect(row?.cooldown).toBe(900); // maximised, not unbounded
  });

  it('POST /admin/projects/:id/maintenance mutes and unmutes', async () => {
    const on = await SELF.fetch('http://localhost/admin/projects/svc/maintenance', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'enabled=true&duration=600',
    });
    expect(on.status).toBe(200);
    expect((await on.json<{ maintenance_mode: boolean }>()).maintenance_mode).toBe(true);

    const off = await SELF.fetch('http://localhost/admin/projects/svc/maintenance', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'enabled=false',
    });
    expect((await off.json<{ maintenance_mode: boolean }>()).maintenance_mode).toBe(false);
  });

  it('POST /admin/projects/new creates a project with NO template check (WD-01: auto self check = scheduled DEAD false alarm)', async () => {
    const res = await SELF.fetch('http://localhost/admin/projects/new', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'project_id=new-proj&display_name=New+Proj&token=abcdef1234567890abcdef',
    });
    expect(res.status).toBe(200);

    const project = await getProject('new-proj');
    expect(project?.display_name).toBe('New Proj');
    const checks = await DB.prepare('SELECT * FROM checks WHERE project_id = ?').bind('new-proj').all();
    expect(checks.results).toHaveLength(0); // checks are the client's declaration, not a template
  });

  it('POST /admin/projects/new rejects a weak token (<16 chars, server-side #17)', async () => {
    const res = await SELF.fetch('http://localhost/admin/projects/new', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'project_id=weak-proj&display_name=Weak&token=short',
    });
    expect(res.status).toBe(200); // htmx fragment convention: errors render as HTML
    const text = await res.text();
    expect(text).toContain('at least 16 characters');
    expect(await getProject('weak-proj')).toBeNull();
  });

  it('POST /admin/projects/new rejects a project_id outside the safe charset (stored-XSS hardening)', async () => {
    const evilId = "a' || alert(1) || '";
    const res = await SELF.fetch('http://localhost/admin/projects/new', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        project_id: evilId,
        display_name: 'Evil',
        token: 'abcdef1234567890abcdef',
      }).toString(),
    });
    expect(res.status).toBe(200); // htmx fragment convention: errors render as HTML
    const text = await res.text();
    expect(text).toContain('Invalid Project ID');
    expect(text).not.toContain(evilId); // the payload is never echoed back

    expect(await getProject(evilId)).toBeNull();
  });
});

describe('public dashboard', () => {
  it('GET / renders without auth but has no maintenance mute buttons', async () => {
    await seedProject({ id: 'svc', token: 'tok-1234567890' });
    await seedCheck('svc', { id: 'svc:health', name: 'health' });

    const res = await SELF.fetch('http://localhost/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Test Project'); // display name is rendered
    // The public dashboard must not expose maintenance controls anymore
    expect(html).not.toContain('hx-post="/api/maintenance/');
  });
});

describe('admin email settings — email-king gateway (2026-09-05)', () => {
  beforeEach(async () => {
    await resetDb();
    await setEmailSettings();
  });

  const postForm = (url: string, body: string) =>
    SELF.fetch(`http://localhost${url}`, {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

  it('POST /admin/settings/email saves fields; empty token keeps the stored one', async () => {
    const res = await postForm(
      '/admin/settings/email',
      'email_gateway_url=https://ek-gw.example/api/v1/send&email_api_token=&email_recipient=ops@example.com',
    );
    expect(res.status).toBe(200);

    expect(await getSetting('email_gateway_url')).toBe('https://ek-gw.example/api/v1/send');
    expect(await getSetting('email_api_token')).toBe(TEST_EMAIL.email_api_token); // empty = keep
    expect(await getSetting('email_recipient')).toBe('ops@example.com');
  });

  it('POST /admin/settings/email-test delivers via the gateway and reports ok', async () => {
    let posted = '';
    network.use(http.post(TEST_EMAIL.email_gateway_url, async ({ request }) => {
      posted = await request.text();
      return HttpResponse.json({ status: 'sent', message_id: 'm1' });
    }));

    const res = await postForm('/admin/settings/email-test', '');
    expect(res.status).toBe(200);
    const body = await res.json<{ ok: boolean }>();
    expect(body.ok).toBe(true);
    expect(posted).toContain(TEST_EMAIL.email_recipient);
  });

  it('POST /admin/settings/email-test surfaces gateway error codes', async () => {
    network.use(http.post(TEST_EMAIL.email_gateway_url, () =>
      HttpResponse.json({ detail: { code: 'suppressed', message: 'recipient suppressed' } }, { status: 403 })));

    const res = await postForm('/admin/settings/email-test', '');
    const body = await res.json<{ ok: boolean; error?: string }>();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('suppressed');
  });

  it('POST /admin/settings/email-test reports unconfigured email as ok:false', async () => {
    await DB.prepare('DELETE FROM settings').run();

    const res = await postForm('/admin/settings/email-test', '');
    const body = await res.json<{ ok: boolean; error?: string }>();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('not configured');
  });
});

describe('WD-03 — admin form endpoints reject JSON bodies (415, no silent empty save)', () => {
  beforeEach(async () => {
    await resetDb();
    await setEmailSettings();
  });

  const postJson = (url: string, body: unknown) =>
    SELF.fetch(`http://localhost${url}`, {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('POST /admin/settings/email with JSON → 415 and stored settings untouched', async () => {
    const res = await postJson('/admin/settings/email', {
      email_gateway_url: '', email_api_token: '', email_recipient: '',
    });
    expect(res.status).toBe(415);
    expect((await res.json<{ error: string }>()).error).toContain('WD-03');
    // nothing was clobbered with empty values — the original WD-03 trap
    expect(await getSetting('email_gateway_url')).toBe(TEST_EMAIL.email_gateway_url);
    expect(await getSetting('email_recipient')).toBe(TEST_EMAIL.email_recipient);
  });

  it('POST /admin/settings/slack with JSON → 415', async () => {
    const res = await postJson('/admin/settings/slack', { api_token: '', channel_critical: '' });
    expect(res.status).toBe(415);
  });

  it('POST /admin/checks/:id/toggle with JSON → 415 (no silent monitor=0)', async () => {
    await seedProject({ id: 'svc', token: 'tok-1234567890' });
    await seedCheck('svc', { id: 'svc:health', name: 'health', monitor: 1 });

    const res = await postJson('/admin/checks/svc:health/toggle', { monitor: 0 });
    expect(res.status).toBe(415);

    const row = await DB.prepare('SELECT monitor FROM checks WHERE id = ?').bind('svc:health').first<{ monitor: number }>();
    expect(row?.monitor).toBe(1); // untouched — a JSON body must never silently pause monitoring
  });
});

describe('admin feature round 2026-09-05 — slack-test / token lifecycle / logs', () => {
  beforeEach(async () => {
    await resetDb();
    await setSlackSettings();
  });

  const postForm = (url: string, body: string) =>
    SELF.fetch(`http://localhost${url}`, {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

  it('POST /admin/settings/slack-test delivers to the level channel and reports ok', async () => {
    let posted = '';
    network.use(http.post('https://slack.com/api/chat.postMessage', async ({ request }) => {
      posted = await request.text();
      return HttpResponse.json({ ok: true });
    }));

    const res = await postForm('/admin/settings/slack-test', 'level=critical');
    expect(res.status).toBe(200);
    const body = await res.json<{ ok: boolean }>();
    expect(body.ok).toBe(true);
    expect(posted).toContain(TEST_SLACK.channel_critical);
  });

  it('POST /admin/settings/slack-test surfaces Slack API errors as ok:false', async () => {
    network.use(http.post('https://slack.com/api/chat.postMessage', () =>
      HttpResponse.json({ ok: false, error: 'channel_not_found' })));

    const res = await postForm('/admin/settings/slack-test', 'level=warning');
    expect(res.status).toBe(200);
    const body = await res.json<{ ok: boolean; error?: string }>();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('channel_not_found');
  });

  it('POST /admin/settings/slack-test reports unconfigured token instead of silently passing', async () => {
    await DB.prepare('DELETE FROM settings').run();

    const res = await postForm('/admin/settings/slack-test', 'level=recovery');
    expect(res.status).toBe(200);
    const body = await res.json<{ ok: boolean; error?: string }>();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('not configured');
  });

  it('POST /admin/settings/slack-test rejects an invalid level (400)', async () => {
    const res = await postForm('/admin/settings/slack-test', 'level=info');
    expect(res.status).toBe(400);
  });

  it('GET /admin/generate-token returns a 48-hex token (enroll.sh-equivalent)', async () => {
    const res = await SELF.fetch('http://localhost/admin/generate-token', {
      headers: { Authorization: basic(ADMIN_PASSWORD) },
    });
    expect(res.status).toBe(200);
    const { token } = await res.json<{ token: string }>();
    expect(token).toMatch(/^[0-9a-f]{48}$/);
  });

  it('POST /admin/projects/:id/rotate-token rotates — old token 403, new token works', async () => {
    await seedProject({ id: 'svc', token: 'old-token-1234567890abcdef' });

    const res = await SELF.fetch('http://localhost/admin/projects/svc/rotate-token', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...XHR },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const match = text.match(/[0-9a-f]{48}/);
    if (!match) throw new Error(`no token revealed in fragment: ${text.slice(0, 120)}`);
    const newToken = match[0];
    expect(await getProject('svc')).toMatchObject({ token: newToken });

    // the revealed-once fragment is behind the auth gate
    expect(text).toContain('只顯示這一次');

    const configWith = (token: string) =>
      SELF.fetch('http://localhost/api/config', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: 'svc', display_name: 'Svc', checks: [] }),
      });
    expect((await configWith('old-token-1234567890abcdef')).status).toBe(403);
    expect((await configWith(newToken)).status).toBe(200);
  });

  it('GET /admin/logs filters by project, respects limit, requires auth', async () => {
    await seedProject({ id: 'a', token: 'tok-a-1234567890' });
    await seedProject({ id: 'b', token: 'tok-b-1234567890' });
    for (let i = 0; i < 3; i++) {
      await DB.prepare("INSERT INTO logs (check_id, status, latency, message, created_at) VALUES ('a:hb', 'ok', 10, 'm', ?)")
        .bind(1700000000 + i)
        .run();
    }
    await DB.prepare("INSERT INTO logs (check_id, status, created_at) VALUES ('b:hb', 'ok', 1700000000)").run();

    const unauth = await SELF.fetch('http://localhost/admin/logs');
    expect(unauth.status).toBe(401);

    const res = await SELF.fetch('http://localhost/admin/logs?project=a&limit=2', {
      headers: { Authorization: basic(ADMIN_PASSWORD) },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('a:hb');
    expect(text).not.toContain('b:hb');
    expect((text.match(/<tr>/g) ?? []).length).toBe(2); // limit honored
  });

  it('GET /admin/logs escapes LIKE wildcards in the project prefix', async () => {
    await seedProject({ id: 'svc', token: 'tok-1234567890' });
    await seedProject({ id: 'svc-2', token: 'tok-1234567891' });
    await DB.prepare("INSERT INTO logs (check_id, status, created_at) VALUES ('svc:hb', 'ok', 1700000000)").run();
    await DB.prepare("INSERT INTO logs (check_id, status, created_at) VALUES ('svc-2:hb', 'ok', 1700000000)").run();

    const res = await SELF.fetch('http://localhost/admin/logs?project=svc', {
      headers: { Authorization: basic(ADMIN_PASSWORD) },
    });
    const text = await res.text();
    expect(text).toContain('svc:hb');
    expect(text).not.toContain('svc-2:hb'); // anchored on `project:` — no sibling bleed
  });
});

describe('CF usage monitor endpoints', () => {
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const post = (body: string, extra: Record<string, string> = {}) =>
    SELF.fetch('http://localhost/admin/cf-usage/accounts', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest', ...FORM, ...extra },
      body,
    });

  it('gates the account CRUD endpoints behind Basic Auth + CSRF marker', async () => {
    // XHR marker present so the request clears the CSRF guard and reaches
    // the Basic-Auth gate (middleware order: CSRF runs first).
    const unauth = await SELF.fetch('http://localhost/admin/cf-usage/accounts', {
      method: 'POST',
      headers: { ...FORM, 'X-Requested-With': 'XMLHttpRequest' },
      body: 'account_id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&label=X&plan=free',
    });
    expect(unauth.status).toBe(401);

    const noXhr = await SELF.fetch('http://localhost/admin/cf-usage/accounts', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...FORM },
      body: 'account_id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&label=X&plan=free',
    });
    expect(noXhr.status).toBe(403);

    const del = await SELF.fetch('http://localhost/admin/cf-usage/accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
      method: 'DELETE',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    expect(del.status).toBe(401);
  });

  it('accepts the htmx-native HX-Request marker (what a browser actually sends)', async () => {
    // Regression (2026-09-11): the guard used to check the nonexistent
    // 'X-HX-Request' name, and htmx 1.9.10 sends neither that nor
    // X-Requested-With — every htmx form POST without an explicit
    // hx-headers workaround got a silent 403. The real default marker is
    // HX-Request (see dashboard.ts); it must clear the CSRF guard and
    // reach the Basic-Auth gate below.
    const hxOnly = await SELF.fetch('http://localhost/admin/cf-usage/accounts', {
      method: 'POST',
      headers: { ...FORM, 'HX-Request': 'true' },
      body: 'account_id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&label=X&plan=free',
    });
    expect(hxOnly.status).toBe(401); // CSRF passed → stopped by Basic Auth

    const hxOnlyAuthed = await SELF.fetch('http://localhost/admin/cf-usage/accounts', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), ...FORM, 'HX-Request': 'true' },
      body: 'account_id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&label=X&plan=free',
    });
    expect(hxOnlyAuthed.status).toBe(200); // reaches the handler (validation fragment)
  });

  it('creates an account (valid id/label/token/plan) without echoing the token', async () => {
    const res = await post(
      `account_id=${TEST_CF.accountId}&label=Test+Account&api_token=${TEST_CF.token}&plan=free`
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('帳號已儲存');
    expect(text).not.toContain(TEST_CF.token);

    const row = await getCfAccount(TEST_CF.accountId);
    expect(row).toMatchObject({ label: 'Test Account', api_token: TEST_CF.token, plan: 'free', enabled: 1 });
  });

  it('rejects invalid account ids, plans, missing/short tokens with a red fragment', async () => {
    const badId = await post('account_id=zzz&label=X&api_token=tttt&plan=free');
    expect(await badId.text()).toContain('Invalid Account ID');
    expect(await getCfAccount('zzz')).toBeNull();

    const badPlan = await post(`account_id=${TEST_CF.accountId}&label=X&api_token=${TEST_CF.token}&plan=enterprise`);
    expect(await badPlan.text()).toContain('Plan');

    const noToken = await post(`account_id=${TEST_CF.accountId}&label=X&plan=free`);
    expect(await noToken.text()).toContain('API Token 必填');

    // "太短" branch needs an existing row (edit path) — create-path with a
    // short token hits the 必填 branch first.
    await seedCfAccount();
    const shortToken = await post(`account_id=${TEST_CF.accountId}&label=X&api_token=short&plan=free`);
    expect(await shortToken.text()).toContain('太短');
  });

  it('rejects a label already used by another account (TODO #21 regression)', async () => {
    await seedCfAccount({ label: 'Taken Label' });
    const otherId = 'b'.repeat(32);

    // Create path: duplicate label on a different account → red fragment, no row.
    const create = await post(`account_id=${otherId}&label=Taken+Label&api_token=${TEST_CF.token}&plan=free`);
    expect(await create.text()).toContain('已被其他帳號使用');
    expect(await getCfAccount(otherId)).toBeNull();

    // Update path: renaming account A to account B's label → rejected.
    await seedCfAccount({ account_id: otherId, label: 'Other Account' });
    const rename = await post(`account_id=${otherId}&label=Taken+Label&api_token=&plan=free`);
    expect(await rename.text()).toContain('已被其他帳號使用');
    expect((await getCfAccount(otherId))?.label).toBe('Other Account');

    // Self-exclusion: re-saving with the account's own label still works.
    const self = await post(`account_id=${TEST_CF.accountId}&label=Taken+Label&api_token=&plan=free`);
    expect(await self.text()).toContain('帳號已儲存');
    expect((await getCfAccount(TEST_CF.accountId))?.label).toBe('Taken Label');
  });

  it('rejects JSON bodies with 415 (WD-03 guard)', async () => {
    const res = await SELF.fetch('http://localhost/admin/cf-usage/accounts', {
      method: 'POST',
      headers: {
        Authorization: basic(ADMIN_PASSWORD),
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ account_id: TEST_CF.accountId, label: 'X' }),
    });
    expect(res.status).toBe(415);
  });

  it('update with empty api_token keeps the stored token', async () => {
    await seedCfAccount({ label: 'Old Label' });
    const res = await post(`account_id=${TEST_CF.accountId}&label=New+Label&api_token=&plan=paid`);
    expect(res.status).toBe(200);
    const row = await getCfAccount(TEST_CF.accountId);
    expect(row).toMatchObject({ label: 'New Label', api_token: TEST_CF.token, plan: 'paid' });
  });

  it('edit modal renders masked token, never the stored value', async () => {
    await seedCfAccount();
    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/edit`,
      { headers: { Authorization: basic(ADMIN_PASSWORD) } }
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Edit CF Account');
    expect(text).not.toContain(TEST_CF.token);
    expect(text).toContain(`••••••••${TEST_CF.token.slice(-4)}`);
  });

  it('toggles polling on/off', async () => {
    await seedCfAccount({ enabled: 1 });
    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/toggle`,
      {
        method: 'POST',
        headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest', ...FORM },
        body: 'enabled=0',
      }
    );
    expect(res.status).toBe(200);
    expect((await getCfAccount(TEST_CF.accountId))?.enabled).toBe(0);
  });

  it('deletes an account and cascades its usage-state rows (X-Deleted header)', async () => {
    await seedCfAccount();
    await DB.prepare(
      `INSERT INTO cf_usage_state (day_utc, account_id, metric, value) VALUES ('2026-09-11', ?, 'd1_rows_read', 123)`
    ).bind(TEST_CF.accountId).run();

    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}`,
      { method: 'DELETE', headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest' } }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Deleted')).toBe('true');
    expect(await getCfAccount(TEST_CF.accountId)).toBeNull();
    expect(await getUsageState('2026-09-11', TEST_CF.accountId)).toHaveLength(0);

    const missing = await SELF.fetch(
      'http://localhost/admin/cf-usage/accounts/cccccccccccccccccccccccccccccccc',
      { method: 'DELETE', headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest' } }
    );
    expect(missing.status).toBe(404);
  });

  it('run endpoint polls now and returns the summary JSON', async () => {
    await seedCfAccount();
    network.use(
      http.post(TEST_CF.gqlUrl, () => HttpResponse.json({ data: { viewer: { accounts: [{}] } } }))
    );

    const res = await SELF.fetch('http://localhost/admin/cf-usage/run', {
      method: 'POST',
      headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ polled: 1, recorded: 9, alertsSent: 0, failures: [] });
  });

  it('GET /admin renders the CF tab with a masked token and never the value', async () => {
    await seedCfAccount();
    const res = await SELF.fetch('http://localhost/admin', {
      headers: { Authorization: basic(ADMIN_PASSWORD) },
    });
    const text = await res.text();
    expect(text).toContain('CF 用量');
    expect(text).toContain('立即輪詢');
    expect(text).not.toContain(TEST_CF.token);
    expect(text).toContain(`••••••••${TEST_CF.token.slice(-4)}`);
  });
});

// ============================================================================
// Pages manual aliases (2026-09-14) — CF analytics exposes only internal
// scriptNames with NO API mapping to the project (verified, see
// cfResources.ts header); the operator names each row once via this panel.
// ============================================================================

describe('Pages alias endpoints', () => {
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const SCRIPT = 'pages-worker--13581012-production';

  /** Two-day detail fixture: today's row has no date dimension (defensive
   *  today bucket), the fixed 2026-09-10 row reads as yesterday on any real
   *  run date (dashboard.test idiom). */
  const aliasFixture = () =>
    HttpResponse.json({
      data: {
        viewer: {
          accounts: [
            {
              pgs: [
                { dimensions: { scriptName: SCRIPT }, sum: { requests: 1500 } },
                { dimensions: { scriptName: SCRIPT, date: '2026-09-10' }, sum: { requests: 250 } },
              ],
            },
          ],
        },
      },
    });

  const getAliasRow = async () =>
    DB.prepare("SELECT name FROM cf_resource_names WHERE resource_type = 'pages' AND resource_id = ?")
      .bind(SCRIPT)
      .first<{ name: string }>();

  beforeEach(async () => {
    await seedCfAccount();
    resetResourceCaches(); // module detail cache survives across tests (shared worker)
    network.use(http.post(TEST_CF.gqlUrl, aliasFixture));
  });

  it('GET panel lists Pages rows with today/yesterday counts, behind the auth gate', async () => {
    const unauth = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/pages-aliases`
    );
    expect(unauth.status).toBe(401);

    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/pages-aliases`,
      { headers: { Authorization: basic(ADMIN_PASSWORD) } }
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Pages 專案命名');
    expect(html).toContain(SCRIPT); // raw scriptName for dashboard cross-check
    expect(html).toContain('1,500'); // today
    expect(html).toContain('250'); // yesterday
    expect(html).toContain('比對'); // the how-to-identify hint
  });

  it('POST saves the alias into cf_resource_names and re-renders the panel with it', async () => {
    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/pages-aliases`,
      {
        method: 'POST',
        headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest', ...FORM },
        body: `script_name=${encodeURIComponent(SCRIPT)}&alias=photo-web`,
      }
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('已儲存「photo-web」');
    expect(html).toContain('value="photo-web"'); // input pre-filled on re-render
    expect((await getAliasRow())?.name).toBe('photo-web');
  });

  it('POST with an empty alias deletes the stored row (revert to #tag)', async () => {
    await seedResourceName(TEST_CF.accountId, 'pages', SCRIPT, 'photo-web');
    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/pages-aliases`,
      {
        method: 'POST',
        headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest', ...FORM },
        body: `script_name=${encodeURIComponent(SCRIPT)}&alias=`,
      }
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('已清除');
    expect(await getAliasRow()).toBeNull();
  });

  it('POST rejects a script_name outside the pages-worker pattern', async () => {
    const res = await SELF.fetch(
      `http://localhost/admin/cf-usage/accounts/${TEST_CF.accountId}/pages-aliases`,
      {
        method: 'POST',
        headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest', ...FORM },
        body: `script_name=evil<script>&alias=x`,
      }
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('script_name 格式錯誤');
    expect(await getAliasRow()).toBeNull();
  });

  it('POST rejects an unknown account', async () => {
    const res = await SELF.fetch(
      'http://localhost/admin/cf-usage/accounts/cccccccccccccccccccccccccccccccc/pages-aliases',
      {
        method: 'POST',
        headers: { Authorization: basic(ADMIN_PASSWORD), 'X-Requested-With': 'XMLHttpRequest', ...FORM },
        body: `script_name=${encodeURIComponent(SCRIPT)}&alias=x`,
      }
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('帳號不存在');
  });
});
