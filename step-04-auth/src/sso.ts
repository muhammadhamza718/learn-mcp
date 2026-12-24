const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlDecode(value: string): Uint8Array | null {
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export interface SsoContinuation {
  organizationId: string;
  providerId: string;
  oauthQuery: string;
  expiresAt: number;
}

/** Signs the short-lived state that carries the company and OAuth query across the IdP redirect. */
export async function signSsoContinuation(
  secret: string,
  continuation: SsoContinuation,
): Promise<string> {
  const payload = base64UrlEncode(
    encoder.encode(JSON.stringify({
      organizationId: continuation.organizationId,
      providerId: continuation.providerId,
      oauthQuery: continuation.oauthQuery,
      expiresAt: continuation.expiresAt,
    })),
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    encoder.encode(payload),
  );
  return `${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/** Verifies signature and expiry before the completion route changes any session state. */
export async function verifySsoContinuation(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
): Promise<SsoContinuation | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  const signatureBytes = base64UrlDecode(signature);
  if (!signatureBytes) return null;

  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      signatureBytes,
      encoder.encode(payload),
    );
  } catch {
    return null;
  }
  if (!valid) return null;

  const payloadBytes = base64UrlDecode(payload);
  if (!payloadBytes) return null;

  try {
    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as Record<string, unknown>;
    if (
      typeof parsed.organizationId !== "string" ||
      parsed.organizationId.length === 0 ||
      typeof parsed.providerId !== "string" ||
      parsed.providerId.length === 0 ||
      typeof parsed.oauthQuery !== "string" ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt) ||
      parsed.expiresAt <= nowSeconds
    ) {
      return null;
    }
    return {
      organizationId: parsed.organizationId,
      providerId: parsed.providerId,
      oauthQuery: parsed.oauthQuery,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

/** Parses the comma-separated IdP origin allowlist, accepting bare origins only. */
export function parseSsoIdpOriginAllowlist(raw: string | undefined): string[] {
  const origins = new Set<string>();
  for (const entry of (raw ?? "").split(",")) {
    const candidate = entry.trim();
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol !== "https:" && url.protocol !== "http:") continue;
      if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) continue;
      origins.add(url.origin);
    } catch {
      // Ignore malformed entries instead of widening trust.
    }
  }
  return [...origins];
}

/** Only SSO routes may treat the allowlisted IdP origins as trusted. */
export function isSsoAuthPath(pathname: string): boolean {
  return (
    pathname === "/api/auth/sso" ||
    pathname.startsWith("/api/auth/sso/") ||
    pathname === "/api/auth/sign-in/sso"
  );
}

export function ssoTrustedOriginsForRequest(
  baseUrl: string,
  allowlist: string | undefined,
  request?: Request,
): string[] {
  const origins = new Set<string>();
  try {
    origins.add(new URL(baseUrl).origin);
  } catch {
    // Better Auth will surface an invalid baseURL on its own.
  }
  if (request) {
    const pathname = new URL(request.url).pathname;
    if (isSsoAuthPath(pathname)) {
      for (const origin of parseSsoIdpOriginAllowlist(allowlist)) origins.add(origin);
    }
  }
  return [...origins];
}

export interface SsoProviderMatch {
  providerId: string;
  organizationId: string;
  domain: string;
}

export type SsoProviderLookup =
  | { kind: "found"; provider: SsoProviderMatch }
  | { kind: "not_found" }
  | { kind: "ambiguous" };

function emailDomain(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return null;
  return normalized.slice(at + 1) || null;
}

function providerDomains(domainList: string): string[] {
  return domainList
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain.length > 0);
}

function matchesDomain(domain: string, configured: string): boolean {
  return domain === configured || domain.endsWith(`.${configured}`);
}

/** Finds the single verified company provider for an email domain. */
export async function findSsoProviderForEmail(
  db: D1Database,
  email: string,
): Promise<SsoProviderLookup> {
  const domain = emailDomain(email);
  if (!domain) return { kind: "not_found" };

  const rows = await db
    .prepare(
      "SELECT providerId, organizationId, domain, domainVerified FROM ssoProvider ORDER BY providerId",
    )
    .all<{
      providerId?: unknown;
      organizationId?: unknown;
      domain?: unknown;
      domainVerified?: unknown;
    }>();

  const matches: SsoProviderMatch[] = [];
  for (const row of rows.results ?? []) {
    if (row.domainVerified !== 1 && row.domainVerified !== true) continue;
    if (
      typeof row.providerId !== "string" ||
      typeof row.organizationId !== "string" ||
      row.organizationId.length === 0 ||
      typeof row.domain !== "string"
    ) {
      continue;
    }
    if (providerDomains(row.domain).some((configured) => matchesDomain(domain, configured))) {
      matches.push({
        providerId: row.providerId,
        organizationId: row.organizationId,
        domain: row.domain,
      });
    }
  }

  if (matches.length === 0) return { kind: "not_found" };
  const organizationIds = new Set(matches.map((match) => match.organizationId));
  if (organizationIds.size > 1) return { kind: "ambiguous" };
  return { kind: "found", provider: matches[0]! };
}
