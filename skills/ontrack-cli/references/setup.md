# OnTrack CLI Setup & Remote MCP

## Install and Sign In

```bash
npm install -g ontrack
export ONTRACK_BASE_URL="https://ontrack.example.edu"  # your institution's OnTrack site
ontrack auth login
```

## Authentication & Session Renewal

- Sign in with `ontrack auth login`: `--browser` opens a private CLI browser, `--reuse-browser` reuses the everyday browser's cookies, `--paste` reads credentials from stdin.
- `auth status --local` reads the cache without a network call, `auth renew` renews once, and `auth logout` ends the session and clears the session and read caches.
- Credentials set in the environment or config override the cache.
- `auth status --local` and `doctor` report `renewal_expires_at`. Under 24 hours left, ask the user to sign in on the OnTrack website or run `auth login`, because renewal stops working once it lapses. `doctor` exits 3 when a check fails.

## Set Up Remote MCP

Copy this checklist into your reply and tick each step as it is done. The person does three steps in a browser; the agent runs the rest and waits at each.

```text
- [ ] `ontrack auth status` works, so the site is configured
- [ ] `okta-auth --help` runs; otherwise `npm install -g okta-auth-cli`
- [ ] Run `okta-auth setup`. PERSON: saves their Okta username, password and authenticator secret on the page it opens
- [ ] Run `npx wrangler whoami`; if signed out, run `npx wrangler login`. PERSON: approves Cloudflare in the browser
- [ ] Run `ontrack mcp deploy` and give the person the `url` and `pairing_code` it prints
- [ ] PERSON: adds the URL as a custom connector in their AI app and types the code on the approval page
- [ ] Run `ontrack mcp status` and confirm `session.username` is theirs
```

- Remote MCP security: never ask for the Okta password or authenticator secret in chat, and never run `okta-auth export`.
- A pairing code lasts ten minutes and approves one client. Running `mcp deploy` again updates the server in place.
