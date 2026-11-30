'use strict';

/**
 * Strict-live regressions: no demo surfaces, no fabricated data, honest sandbox
 * labels and PII-free promotion payloads.
 */

const {
  app,
  request,
  pool,
  providers,
  providerMeta,
  insertNotification,
  insertUser,
  createCampFixture,
  book,
  hold,
  confirm,
} = require('../helpers/api');
const { createProviders } = require('../../lib/providers');

describe('strict live / real data only', () => {
  it('health reports a strict live backend with no simulated data', async () => {
    const response = await request(app).get('/api/health').expect(200);
    expect(response.body).toMatchObject({
      ok: true,
      demoMode: false,
      database: 'connected',
      socket: 'ready',
    });
    expect(JSON.stringify(response.body)).not.toMatch(/simulated|sample|mock/i);
  });

  it('returns 404 for every removed demo endpoint', async () => {
    const cases = [
      ['post', '/api/auth/demo-login', { role: 'ADMIN' }],
      ['post', '/api/demo/rush', { campId: 1 }],
      ['get', '/api/demo/status', undefined],
      ['post', '/api/demo/reset', {}],
    ];
    for (const [method, url, body] of cases) {
      const call = request(app)[method](url);
      const response = body === undefined ? await call : await call.send(body);
      expect(response.status).toBe(404);
      expect(response.body.code).not.toBe('USER_EXISTS');
    }
  });

  it('labels sandbox providers honestly and never claims a real delivery', async () => {
    const sandbox = createProviders(
      { SMTP_HOST: '', SMTP_USER: '', BREVO_API_KEY: '', FAST2SMS_API_KEY: '' },
      { quiet: true },
    );
    expect(sandbox.email).toMatchObject({ name: 'Email Sandbox', live: false });
    expect(sandbox.sms).toMatchObject({ name: 'SMS Sandbox', live: false });
    expect(sandbox.push).toMatchObject({ name: 'Web Push Sandbox', live: false });
    expect(await sandbox.email.send({ to: 'patient@example.org', subject: 'x', text: 'x' })).toMatchObject({
      simulated: true,
      provider: 'Email Sandbox',
    });
    expect(await sandbox.sms.send({ to: '9999999999', text: 'x' })).toMatchObject({
      simulated: true,
      provider: 'SMS Sandbox',
    });
    expect(await sandbox.push.send({ subscriptions: [], subject: 'x', text: 'x' })).toMatchObject({
      simulated: true,
      provider: 'Web Push Sandbox',
      accepted: 0,
    });

    const live = createProviders(
      {
        SMTP_HOST: 'smtp.example.org',
        SMTP_USER: 'user',
        SMTP_PASS: 'secret',
        FAST2SMS_API_KEY: 'live-key',
      },
      { quiet: true },
    );
    expect(live.email).toMatchObject({ name: 'SMTP', live: true });
    expect(live.sms).toMatchObject({ name: 'Fast2SMS', live: true });
    expect(live.push).toMatchObject({ name: 'Web Push Sandbox', live: false });

    // Every notification written by the live API must pair SIMULATED with a
    // Sandbox provider — a fake gateway is never presented as a real delivery.
    const admin = await insertUser({ role: 'ADMIN' });
    const patient = await insertUser({ role: 'PATIENT' });
    const fixture = await createCampFixture({ capacity: 3, startsInHours: 96 });
    await book({ token: patient.token, slotId: fixture.slotId }).expect(201);
    const log = await request(app)
      .get('/api/admin/notifications?page=1&pageSize=20')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(log.body.notifications.length).toBeGreaterThan(0);
    for (const row of log.body.notifications) {
      expect(row.simulated).toBe(row.status === 'SIMULATED');
      if (row.simulated) expect(row.provider).toMatch(/Sandbox/i);
      else expect(row.provider).not.toMatch(/Sandbox/i);
    }
  });

  it('uses the Brevo HTTPS API for email when SMTP is blocked by the host', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (String(url).includes('/v3/senders')) {
        return new Response(
          JSON.stringify({ senders: [{ email: 'sender@example.org', active: true }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ messageId: 'brevo-message-1' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }));
    try {
      const brevo = createProviders({
        BREVO_API_KEY: 'brevo-key',
        MAIL_FROM: 'CHSC <sender@example.org>',
      }, { quiet: true });
      expect(brevo.email).toMatchObject({ name: 'Brevo API', live: true });
      const result = await brevo.email.send({
        to: 'patient@example.org',
        subject: 'CHSC test',
        text: 'Logistics only',
        html: '<img src="cid:chsc-ticket" alt="pass">',
        attachments: [{ filename: 'chsc-pass.png', content: Buffer.from('png'), cid: 'chsc-ticket' }],
      });
      expect(result).toMatchObject({
        provider: 'Brevo API',
        simulated: false,
        reference: 'brevo-message-1',
      });
      const send = calls.find((call) => String(call.url).includes('/v3/smtp/email'));
      expect(send.url).toBe('https://api.brevo.com/v3/smtp/email');
      const body = JSON.parse(send.init.body);
      expect(body.sender).toEqual({ name: 'CHSC', email: 'sender@example.org' });
      expect(body.to).toEqual([{ email: 'patient@example.org' }]);
      expect(body.htmlContent).toContain('data:image/png;base64,');
      expect(body.attachment).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses to claim SENT when Brevo has not verified the sender', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ senders: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    try {
      const brevo = createProviders({
        BREVO_API_KEY: 'brevo-key',
        MAIL_FROM: 'CHSC <yourname@gmail.com>',
      }, { quiet: true });
      await expect(
        brevo.email.send({ to: 'patient@example.org', subject: 'x', text: 'x' }),
      ).rejects.toThrow(/not verified/);
      // Brevo would answer 201 for an unverified sender and reject later, so
      // the message must never be submitted at all.
      expect(calls.some((call) => String(call.url).includes('/v3/smtp/email'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('starts live-provider audit rows with the schema-valid QUEUED status', async () => {
    const previousLive = providers.sms.live;
    providers.sms.live = true;
    try {
      expect(providerMeta('SMS').status).toBe('QUEUED');
      const row = await insertNotification(pool, {
        channel: 'SMS',
        type: 'BOOKING_CONFIRMED',
        recipient: '9999999999',
        subject: 'CHSC test',
        message: 'Regression: live status must match the ENUM.',
        dedupeKey: `live-status-${Date.now()}`,
      });
      expect(row.status).toBe('QUEUED');
      const [[stored]] = await pool.query('SELECT status FROM notifications_log WHERE id = ?', [
        row.id,
      ]);
      expect(stored.status).toBe('QUEUED');
    } finally {
      providers.sms.live = previousLive;
    }
  });

  it('analytics provenance is live-mysql with no fabricated KPI', async () => {
    const admin = await insertUser({ role: 'ADMIN' });
    const response = await request(app)
      .get('/api/admin/analytics')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(response.body.meta).toMatchObject({
      provenance: 'live-mysql',
      engine: 'MySQL aggregate queries',
    });
    expect(response.body.kpis).not.toHaveProperty('noShowReductionPct');
    for (const key of ['bookingsVsCapacity', 'attendanceVsNoShow', 'hourlyUtilisation']) {
      expect(Array.isArray(response.body[key])).toBe(true);
      for (const row of response.body[key]) expect(row.provenance).toBe('live-mysql');
    }

    const advisor = await request(app)
      .get('/api/admin/capacity-advisor')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(advisor.body.badge).toBe('Rule-Based Statistical Heuristic — NOT Black-Box AI/ML');
  });

  it('auto-promotion returns only id and name for the promoted patient', async () => {
    const holder = await insertUser({ role: 'PATIENT', name: 'Seat Holder' });
    const waiter = await insertUser({ role: 'PATIENT', name: 'Next In Line' });
    const fixture = await createCampFixture({ capacity: 1, startsInHours: 96 });

    const held = await hold({ token: holder.token, slotId: fixture.slotId }).expect(201);
    const active = await confirm({ token: holder.token, bookingId: held.body.booking.id }).expect(200);
    const waiting = await hold({ token: waiter.token, slotId: fixture.slotId }).expect(202);
    expect(waiting.body.waitlist.position).toBe(1);

    const cancelled = await request(app)
      .patch(`/api/bookings/${active.body.booking.id}/cancel`)
      .set('Authorization', `Bearer ${holder.token}`)
      .send({ reason: 'privacy regression' })
      .expect(200);
    expect(cancelled.body.autoPromoted).toBe(true);
    expect(Object.keys(cancelled.body.promotedPatient).sort()).toEqual(['id', 'name']);
    expect(cancelled.body.promotedPatient.id).toBe(waiter.id);
    expect(cancelled.body.promotedPatient.name).toBe('Next In Line');
    const payload = JSON.stringify(cancelled.body);
    expect(payload).not.toContain(waiter.email);
    expect(payload).not.toContain(waiter.phone);
  });

  it('no longer exposes the retired concurrency-proof endpoint', async () => {
    const admin = await insertUser({ role: 'ADMIN' });
    await request(app)
      .post('/api/admin/concurrency-proof')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ campId: 1 })
      .expect(404);
  });

  it('keeps DRAFT camps private while exposing them to the management workspace', async () => {
    const admin = await insertUser({ role: 'ADMIN' });
    const patient = await insertUser({ role: 'PATIENT' });
    const draft = await createCampFixture({ status: 'DRAFT', startsInHours: -72 });

    await request(app).get('/api/camps?scope=manage').expect(403);
    await request(app)
      .get('/api/camps?scope=manage')
      .set('Authorization', `Bearer ${patient.token}`)
      .expect(403);

    const publicCamps = await request(app).get('/api/camps?pageSize=100').expect(200);
    expect(publicCamps.body.camps.some((c) => c.id === draft.campId)).toBe(false);

    const managed = await request(app)
      .get('/api/camps?scope=manage&pageSize=100')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(managed.body.scope).toBe('manage');
    expect(managed.body.camps.some((c) => c.id === draft.campId)).toBe(true);
  });

  it('returns real camp context and address in booking responses', async () => {
    const patient = await insertUser({ role: 'PATIENT' });
    const fixture = await createCampFixture({ capacity: 2, startsInHours: 120 });

    const held = await hold({ token: patient.token, slotId: fixture.slotId }).expect(201);
    expect(held.body.booking).toMatchObject({
      campId: fixture.campId,
      campTitle: expect.any(String),
      campDate: expect.any(String),
      venue: expect.any(String),
      address: 'Test address, Bengaluru',
      startTime: fixture.startTime,
      endTime: fixture.endTime,
    });

    const confirmed = await confirm({ token: patient.token, bookingId: held.body.booking.id }).expect(200);
    expect(confirmed.body.booking.address).toBe('Test address, Bengaluru');
    expect(confirmed.body.booking.campTitle).toBeTruthy();

    const mine = await request(app)
      .get('/api/bookings/me')
      .set('Authorization', `Bearer ${patient.token}`)
      .expect(200);
    expect(mine.body.bookings.some((b) => b.id === held.body.booking.id && b.address)).toBe(true);
  });
});
