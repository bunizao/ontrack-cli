// Node sign-in for an OnTrack site, published as `ontrack/sign-in`: the same chain `ontrack auth
// login` runs (ONTRACK_USERNAME and ONTRACK_TOKEN, a session cached on disk, the everyday
// browser's cookies, an opt-in Okta sign-in, then a CLI-owned Chromium). unicorn signs in with it
// on a CLI host and hands the session to an OnTrackService from `ontrack/core`, with
// `prepareUploads` as the upload reader so the catalog's `submit` can read local files.
export {
  authenticateWithPastedCredentials,
  localAuthStatus,
  loginAuthenticatedSession,
  resolveAuthenticatedSession,
  revokeStoredSession,
  type AuthenticatedSession,
  type LoginAuthenticatedSessionOptions,
  type LoginMode,
  type ResolveAuthenticatedSessionOptions,
  type SessionProvenance,
} from "./auth.js";
export { loadConfig, resolveBaseUrl, resolveConfigPaths, type ConfigPaths, type Environment, type OnTrackConfig } from "./config.js";
export { openSystemBrowser } from "./browser.js";
export { prepareUploads } from "./uploads.js";
