// The runtime-neutral OnTrack package, published as `ontrack/core` for unicorn and other Workers
// and Node programs (unicorn ADR-0054): the client, the shared service, the Operation catalog
// and the Okta sign-in that needs no browser. Nothing here imports Node; tsconfig.core.json checks.
// The browser sign-in and the local file reader a submission needs are Node-only: `ontrack/sign-in`.
export { OnTrackClient, type AuthMethod, type ProjectResourcesArchive } from "./ontrack.js";
export { HttpClient, type AccessCredentials, type DownloadResponse, type HttpClientOptions } from "./http.js";
export { OnTrackService, type ResourceFile, type SessionState, type SessionView, type TaskSheet, type UploadReader } from "./application-core.js";
export { createClock, type Clock } from "./time.js";
export { CliError as OnTrackError } from "./errors.js";
export { ontrackCatalog, ONTRACK_OPERATIONS, projectId } from "./operations.js";

// Sign-in: Okta over plain HTTP, then OnTrack's one-time authToken for a refresh token, and the
// keeper that renews before the refresh token's week runs out.
export { signInToOnTrack, type OktaCredentials, type OnTrackOktaSession, type OnTrackOktaSignInOptions } from "./okta-sign-in.js";
export { attemptOktaSignIn, oktaCredentialsFrom, oktaRenewalDue, OktaAccountMismatch, type OktaAttempt, type OktaState } from "./okta-renewal.js";
export { exchangeRefreshCookies, type ExchangeCookie, type ExchangedSession } from "./token-exchange.js";
export { SessionKeeper, type KeeperOptions, type KeeperRecord, type KeeperStatus, type KeeperStorage, type KeptSession } from "./session-keeper.js";
