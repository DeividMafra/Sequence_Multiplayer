'use strict';
const path = require('node:path');

function mountIdentity(app, server, wss) {
  if (process.env.BSC_IDENTITY_APP_SSO !== 'true') {
    app.get('/bsc-identity-client.js', (_req, res) => res.type('js').send(''));
    return Promise.resolve();
  }
  const {createPool} = require('mysql2/promise');
  const {createIdentityApp} = require('./identity-app-rp');
  const {appMiddleware, appUpgrade} = require('./identity-app-host');
  const uri = process.env.BSC_IDENTITY_APP_DATABASE_URL;
  if (!uri) throw new Error('Identity database configuration missing');
  const pool = createPool(uri);
  const ready = createIdentityApp({pool});
  app.use((req, res, next) => {
    ready.then(gate => appMiddleware(gate)(req, res, next), next);
  });
  app.get('/bsc-identity-client.js', (_req, res) => {
    res.sendFile(path.join(__dirname, 'identity-app-client.js'));
  });
  return ready.then(gate => {
    if (wss) server.on('upgrade', appUpgrade(gate, wss));
    const cleanup = setInterval(() => gate.cleanup().catch(() => {
      console.error('Identity session cleanup failed');
    }), 300000);
    cleanup.unref();
  });
}
module.exports = {mountIdentity};
