Live server: https://learn-mcp-step-04.mhamza77188.workers.dev/mcp

Route: FDE Hackathon
Hours: at home ~5 · total ~5

# Step 04 notes: Adding Authorization with Better Auth and D1

## What I built and how to run it

The Stockroom MCP server now requires OAuth sign-in, puts every user in a company (tenant) with a role, and isolates notes by company and user.

- **Worker:** `learn-mcp-step-04` (Streamable HTTP MCP at `/mcp`).
- **Auth:** Better Auth 1.7.30 with `@better-auth/mcp` (OAuth provider), `@better-auth/cimd` (client identification), `jwt()` (signing keys), the `organization` plugin (companies + `admin`/`member` roles), and the optional `@better-auth/sso` plugin (with domain verification and `member` as the default SSO role).
- **D1 (`learn-mcp-step-04-auth`):** auth tables only (`0001_better_auth.sql` and `0002_sso_provider.sql`).
- **Workers KV (`learn-mcp-step-04-notes`):** notes stored under `org:<orgId>:user:<userId>:note:<noteId>`.
- **Tools, resources & prompt:** `list_notes`, `get_note`, `create_note`, `delete_note`, admin-only `list_company_members`, `note://{id}` resources, and `summarize_notes` — all scoped to the verified user and company.
- **Custom routes:** `/login` and `/consent` for sign-in and approval; `/sso/start` and `/sso/complete` to tie company SSO back into the MCP OAuth flow.

Run from `step-04-auth/` (copy `.dev.vars.example` to `.dev.vars` locally; deployed secrets are set with `cf workers secrets update`):

```powershell
npm install
npm run dev        # local Worker (cf dev)
npm test           # Vitest in the Workers runtime
npm run typecheck  # cf workers types && tsc
npm run deploy     # cf deploy
```

## My decisions

### Live JWKS debugging lesson
After deploying, both Claude and ChatGPT got past sign-in and consent, then hit HTTP 500 at `/api/auth/oauth2/token`. The `jwks` row in D1 had been created with an older `BETTER_AUTH_SECRET`, so Better Auth couldn't decrypt the private key after the secret was rotated. Deleting the stale `jwks` row (`DELETE FROM jwks`) and redeploying forced a fresh key to be generated and fixed both clients immediately. If `BETTER_AUTH_SECRET` ever rotates, the stored JWKS key has to be cleared or rotated with it.

### Why `list_notes` lagged right after `create_note`
In both Claude and ChatGPT, calling `list_notes` right after `create_note` didn't show the new note yet, even though `get_note` returned it straight away. That's Cloudflare Workers KV eventual consistency — `list()` can take a minute to catch up. You can see it in the screenshots: the note Claude created at `14:19:03 UTC` (`61ae850f...`) showed up in ChatGPT's `list_notes` at `14:21:19 UTC`.

### Security review (Prompt 8)
- **Tokens:** kept strict verification (signature, `iss`, `aud`, `exp`, `azp`) on every `/mcp` call, with `/api/auth/token` disabled and `disableSettingJwtHeader: true`. Added negative tests in `test/mcp-token.test.ts` (tampered signature, wrong `aud`/`iss`, expired, missing `azp`, `Basic` scheme).
- **Registration & redirects:** DCR stays disabled (`403 access_denied`), `/oauth2/create-client` requires a session, and mismatched redirect URIs go to Better Auth's error page instead of redirecting (`test/oauth-registration.test.ts`). The CIMD fetcher refuses 301/302/303/307/308 redirects and allows `304 Not Modified` (`test/cimd-fetch.test.ts`).
- **Auth-page headers and output encoding:** added `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `Content-Security-Policy: frame-ancestors 'none'` on `/login` and `/consent`, and escaped URL-sourced values before embedding them in inline scripts (`test/auth-pages.test.ts`).
- **CORS:** kept `createMcpHandler`'s default wildcard origin with no credentials (tokens are in `Authorization`, not cookies) and strict `Origin` validation returning `403` for invalid browser origins (`test/mcp-cors.test.ts`).

### Company SSO and Enterprise-Managed Authorization (Prompt 9)
- **How SSO fits OAuth:** SSO proves *who* the person is through their company IdP; the server still controls company membership, roles, and MCP access tokens. Providers must belong to an organization and start unverified; new SSO users get the `member` role. `/sso/start` and `/sso/complete` carry a short-lived signed continuation so OAuth resumes after the IdP callback without falling back to the user's personal org.
- **Enterprise-Managed Authorization (ID-JAG):** instead of every employee clicking a consent screen, an IT admin authorizes the connector once and the IdP issues an ID-JAG that the auth server trades for a normal resource-bound token. To support it, our server would need to fetch/verify the IdP's JWKS, check `iss`/`aud`/`exp` (and `nbf`/`jti`), map the subject/email to a user and company, check membership/role, and issue our own MCP access token. `better-auth@1.7.30` and its installed plugins don't have official EMA/ID-JAG support yet, so I documented it here instead of building a custom version.

## Evidence

- **Tests & types:** `npm test` passes (9 files, 64 tests); `npm run typecheck` passes.
- **Claude screenshots:** `claude-consent.png` (OAuth consent), `claude-connected.png` (connected connector), `claude.png` (creating and reading notes).
- **ChatGPT screenshots:** `chatgpt-connected.png` (connected plugin), `chatgpt-list.png` (listing the note created in Claude), `chatgpt.png` (creating and verifying a new note), `chatgpt-summary.png` (final summary).

## Practice

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 B, 15 A

## Reflection

- What I learned: signing in proves who someone is, but every MCP request still has to verify the token, check the user's current company and role, and scope every note key to that verified identity.
- What was hard and how I got past it: the live sign-in failed at the token step even though the clients reached consent; we traced it to an old signing key encrypted with the previous secret, cleared the stale JWKS row, redeployed, and then Claude and ChatGPT connected.
- What I will learn next on my own: how to rotate Better Auth signing keys safely and how to prove tenant isolation across multiple companies in the later database steps.
