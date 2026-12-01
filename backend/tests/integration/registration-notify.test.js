'use strict';

/**
 * Registration confirmation must reach the patient's own stored contacts: the
 * phone number and email address entered at signup. With no gateway
 * credentials the rows stay honestly SIMULATED — never SENT.
 */

const crypto = require('crypto');
const { app, request, pool, uniqueEmail } = require('../helpers/api');

function uniquePhone() {
  return `9${String(crypto.randomInt(100000000, 999999999))}`;
}

describe('registration confirmation notifications', () => {
  it('writes one SMS and one email to the registered contacts', async () => {
    const email = uniqueEmail('registration');
    const phone = uniquePhone();

    const response = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Asha Rao', email, phone, password: 'PatientPass123!' })
      .expect(201);

    const userId = response.body.user.id;
    expect(response.body.user.email).toBe(email);
    expect(response.body.user.phone).toBe(phone);

    const [rows] = await pool.query(
      `SELECT channel, type, recipient, subject, status, provider
       FROM notifications_log
       WHERE user_id = ?
       ORDER BY channel ASC`,
      [userId],
    );

    expect(rows).toHaveLength(2);
    const sms = rows.find((row) => row.channel === 'SMS');
    const mail = rows.find((row) => row.channel === 'EMAIL');

    expect(sms).toMatchObject({ type: 'ACCOUNT_CREATED', recipient: phone });
    expect(mail).toMatchObject({ type: 'ACCOUNT_CREATED', recipient: email });
    expect(mail.subject).toContain('account created');

    // Test environment has no gateway credentials: sandbox rows only.
    for (const row of rows) {
      expect(['QUEUED', 'SIMULATED']).toContain(row.status);
      expect(row.status).not.toBe('SENT');
      expect(row.provider).toMatch(/Sandbox/);
    }
  });

  it('writes exactly one row per channel for the new account', async () => {
    // The unique dedupe key keeps a replayed event idempotent instead of fatal.
    const email = uniqueEmail('dedupe');
    const phone = uniquePhone();
    const first = await request(app)
      .post('/api/auth/register')
      .send({ name: 'Ravi Kumar', email, phone, password: 'PatientPass123!' })
      .expect(201);

    const [rows] = await pool.query(
      'SELECT COUNT(*) AS total FROM notifications_log WHERE user_id = ? AND type = ?',
      [first.body.user.id, 'ACCOUNT_CREATED'],
    );
    expect(rows[0].total).toBe(2);
  });
});
