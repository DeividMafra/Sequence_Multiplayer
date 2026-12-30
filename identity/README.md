Shared BSC SSO backend copied from BestSoccerClinic PR #65 commit 98fe0c8.

Set BSC_IDENTITY_APP_SSO=true only on a configured staging instance. Supply BSC_IDENTITY_APP_DATABASE_URL for its dedicated database, apply the included schema there explicitly, and use the issuer, client, origin, callback and key settings documented in the central PR. The migration is never applied at startup.


## WHC package

Extract the WHC backend archive into a private Node application root outside
the public document root. Set cPanel's Node runtime to 26.15.1 and the startup
file to `app.js`. Serve the app origin through Passenger. The bundled Express
app serves `dist/public` behind its identity middleware. Before activating SSO,
disable any legacy static copy of the game, including alternate hosts that
still serve it publicly. Keep production SSO off until the private configuration
and migrations are in place.
