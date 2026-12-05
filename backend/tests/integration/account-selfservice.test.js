'use strict';

/**
 * Account self-service: correcting the email/phone that every confirmation and
 * reminder is delivered to, and changing a password from a signed-in session.
 *
 * These routes exist because registration data was previously immutable: a
 * patient who changed phone number kept receiving reminders on a dead handset.
 */

const {
  app,
  pool,
  request,
  createPatient,
  countRows,
} = require('../helpers/api');

const CURRENT_PASSWORD = 'Test@1234';

function patchMe(token, body) {
  return request(app).patch('/api/users/me').set('Authorization', `Bearer ${token}`).send(body);
}

function changePassword(token, body) {
  return request(app)
    .post('/api/auth/change-password')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

describe('account self-service', () => {
  let patient;

  beforeAll(async () => {
    patient = await createPatient();
  });

  afterAll(async () => {
    await pool.query('DELETE FROM notifications_log WHERE user_id = ?', [patient.id]);
    await pool.query('DELETE FROM in_app_notifications WHERE user_id = ?', [patient.id]);
    await pool.query('DELETE FROM audit_log WHERE target_type = ? AND target_id = ?', [
      'user',
      patient.id,
    ]);
    await pool.query('DELETE FROM users WHERE id = ?', [patient.id]);
  });

  it('requires authentication for both self-service routes', async () => {
    await request(app).patch('/api/users/me').send({ name: 'Anonymous' }).expect(401);
    await request(app)
      .post('/api/auth/change-password')
      .send({ currentPassword: CURRENT_PASSWORD, newPassword: 'AnotherPass1' })
      .expect(401);
  });

  it('updates a name without asking for the password', async () => {
    const response = await patchMe(patient.token, { name: 'Renamed Patient' }).expect(200);
    expect(response.body.user.name).toBe('Renamed Patient');
    expect(response.body.changed).toEqual(['name']);

    const [[row]] = await pool.query('SELECT name FROM users WHERE id = ?', [patient.id]);
    expect(row.name).toBe('Renamed Patient');
  });

  it('reports a no-op update instead of pretending something changed', async () => {
    const response = await patchMe(patient.token, { name: 'Renamed Patient' }).expect(200);
    expect(response.body.changed).toEqual([]);
    expect(response.body.message).toMatch(/nothing changed/i);
  });

  it('refuses an email change without the current password', async () => {
    const response = await patchMe(patient.token, {
      email: `moved.${patient.id}@test.local`,
    }).expect(400);
    expect(response.body.code).toBe('PASSWORD_REQUIRED');

    const [[row]] = await pool.query('SELECT email FROM users WHERE id = ?', [patient.id]);
    expect(row.email).toBe(patient.email);
  });

  it('rejects an email change with the wrong current password', async () => {
    const response = await patchMe(patient.token, {
      email: `moved.${patient.id}@test.local`,
      currentPassword: 'WrongPassword9',
    }).expect(401);
    expect(response.body.code).toBe('INVALID_PASSWORD');
  });

  it('moves the email and confirms it on the new address', async () => {
    const nextEmail = `moved.${patient.id}@test.local`;
    const response = await patchMe(patient.token, {
      email: nextEmail,
      currentPassword: CURRENT_PASSWORD,
    }).expect(200);

    expect(response.body.user.email).toBe(nextEmail);
    expect(response.body.changed).toContain('email');

    const [[row]] = await pool.query('SELECT email FROM users WHERE id = ?', [patient.id]);
    expect(row.email).toBe(nextEmail);

    const [[notification]] = await pool.query(
      `SELECT channel, recipient, type FROM notifications_log
       WHERE user_id = ? AND type = 'CONTACT_UPDATED' AND channel = 'EMAIL'
       ORDER BY id DESC LIMIT 1`,
      [patient.id],
    );
    expect(notification).toBeTruthy();
    expect(notification.recipient).toBe(nextEmail);
  });

  it('moves the phone and confirms it on the new number', async () => {
    const nextPhone = '9000000123';
    const response = await patchMe(patient.token, {
      phone: nextPhone,
      currentPassword: CURRENT_PASSWORD,
    }).expect(200);

    expect(response.body.user.phone).toBe(nextPhone);

    const [[notification]] = await pool.query(
      `SELECT channel, recipient, type FROM notifications_log
       WHERE user_id = ? AND type = 'CONTACT_UPDATED' AND channel = 'SMS'
       ORDER BY id DESC LIMIT 1`,
      [patient.id],
    );
    expect(notification).toBeTruthy();
    expect(notification.recipient).toBe(nextPhone);
  });

  it('never steals an email or phone that belongs to another account', async () => {
    const other = await createPatient();
    try {
      const emailResponse = await patchMe(patient.token, {
        email: other.email,
        currentPassword: CURRENT_PASSWORD,
      }).expect(409);
      expect(emailResponse.body.code).toBe('EMAIL_IN_USE');

      const phoneResponse = await patchMe(patient.token, {
        phone: other.phone,
        currentPassword: CURRENT_PASSWORD,
      }).expect(409);
      expect(phoneResponse.body.code).toBe('PHONE_IN_USE');
    } finally {
      await pool.query('DELETE FROM users WHERE id = ?', [other.id]);
    }
  });

  it('clears an age group with an explicit null', async () => {
    const response = await patchMe(patient.token, { ageGroup: null }).expect(200);
    expect(response.body.user.ageGroup).toBeNull();
  });

  it('rejects a weak new password before touching the hash', async () => {
    const response = await changePassword(patient.token, {
      currentPassword: CURRENT_PASSWORD,
      newPassword: 'short',
    }).expect(400);
    expect(response.body.code).toBe('VALIDATION_FAILED');
  });

  it('rejects a password change with the wrong current password', async () => {
    const response = await changePassword(patient.token, {
      currentPassword: 'NotMyPassword1',
      newPassword: 'BrandNewPass1',
    }).expect(401);
    expect(response.body.code).toBe('INVALID_PASSWORD');
  });

  it('changes the password, invalidates the old one and emails an alert', async () => {
    const newPassword = 'BrandNewPass1';
    const currentEmail = `moved.${patient.id}@test.local`;
    const staleToken = patient.token;
    const changed = await changePassword(staleToken, {
      currentPassword: CURRENT_PASSWORD,
      newPassword,
    }).expect(200);
    // The token used for the request is revoked by the version bump; keep the
    // replacement so the remaining assertions exercise a real session.
    expect(changed.body.token).toBeTruthy();
    patient.token = changed.body.token;

    // The old bearer token must be rejected even though it has not expired.
    const stale = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${staleToken}`);
    expect(stale.status).toBe(401);

    const oldLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: currentEmail, password: CURRENT_PASSWORD });
    expect(oldLogin.status).toBe(401);

    const newLogin = await request(app)
      .post('/api/auth/login')
      .send({ identifier: currentEmail, password: newPassword });
    expect(newLogin.status).toBe(200);
    expect(newLogin.body.user.id).toBe(patient.id);

    const rows = await countRows(
      `SELECT COUNT(*) AS n FROM notifications_log
       WHERE user_id = ? AND type = 'PASSWORD_CHANGED' AND channel = 'EMAIL'`,
      [patient.id],
    );
    expect(rows).toBe(1);
  });

  it('refuses to reuse the current password as the new one', async () => {
    const response = await changePassword(patient.token, {
      currentPassword: 'BrandNewPass1',
      newPassword: 'BrandNewPass1',
    }).expect(400);
    expect(response.body.code).toBe('VALIDATION_FAILED');
  });
});
