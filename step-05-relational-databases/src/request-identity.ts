import type { AuthInfo } from "@modelcontextprotocol/server";

/** Identity proved by the verified OAuth access token and the current D1 membership row. */
export interface RequestIdentity {
  userId: string;
  orgId: string;
  role: string;
}

export class RequestIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestIdentityError";
  }
}

function requiredString(value: unknown, claim: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RequestIdentityError(`The verified access token is missing a valid ${claim} claim.`);
  }
  return value;
}

/**
 * Resolve who is calling from verified claims, then re-check membership now.
 * A stale token cannot keep a removed or demoted user's old access.
 */
export async function resolveRequestIdentity(
  claims: Record<string, unknown>,
  db: D1Database,
): Promise<RequestIdentity> {
  const userId = requiredString(claims.sub, "sub");
  const orgId = requiredString(claims.org_id, "org_id");

  const membership = await db
    .prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();

  const role = membership?.role;
  if (typeof role !== "string" || role.length === 0) {
    throw new RequestIdentityError("The token's user is not a current member of the token's company.");
  }

  return { userId, orgId, role };
}

/** Read the identity the request gate placed on the MCP auth info. */
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): RequestIdentity {
  const value = authInfo?.extra?.identity;
  if (typeof value !== "object" || value === null) {
    throw new RequestIdentityError("This request has no verified caller identity.");
  }

  const identity = value as Partial<RequestIdentity>;
  return {
    userId: requiredString(identity.userId, "user ID"),
    orgId: requiredString(identity.orgId, "company ID"),
    role: requiredString(identity.role, "role"),
  };
}
