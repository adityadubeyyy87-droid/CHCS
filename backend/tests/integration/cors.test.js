'use strict';

/**
 * A Vite production build marks its module script and stylesheet as
 * `crossorigin`, so the browser sends an Origin header even when the SPA is
 * served by this same Express app. Rejecting that origin blanked the page.
 * These regressions pin both sides: own-host is allowed, foreign is not.
 */

const { app, request } = require('../helpers/api');

describe('CORS origin policy', () => {
  it('allows the service to load its own crossorigin assets', async () => {
    const response = await request(app)
      .get('/api/health')
      .set('Host', 'chsc.example')
      .set('Origin', 'https://chsc.example');
    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe('https://chsc.example');
  });

  it('still rejects a foreign origin', async () => {
    const response = await request(app)
      .get('/api/health')
      .set('Origin', 'https://evil.example');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('CORS_FORBIDDEN');
  });
});
