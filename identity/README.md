Shared BSC SSO backend copied from BestSoccerClinic PR #65 commit 98fe0c8.

Set BSC_IDENTITY_APP_SSO=true only on a configured staging instance. Supply BSC_IDENTITY_APP_DATABASE_URL for its dedicated database, apply the included schema there explicitly, and use the issuer, client, origin, callback and key settings documented in the central PR. The migration is never applied at startup.
