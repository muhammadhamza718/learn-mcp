import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { createAllowlistedCimdFetcher } from "./cimd-fetch";
import { ssoTrustedOriginsForRequest } from "./sso";
import type { BetterAuthOptions } from "better-auth";

export function getAuthOptions(env: Env): BetterAuthOptions {
  return {
    appName: "learn-mcp-step-04",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: (request) =>
      ssoTrustedOriginsForRequest(env.BETTER_AUTH_URL, env.SSO_TRUSTED_IDP_ORIGINS, request),
    emailAndPassword: {
      enabled: true,
    },
    database: env.AUTH_DB,
    databaseHooks: {
      user: {
        create: {
          after: async (user, ctx) => {
            if (!ctx) return;

            const existingMember = await ctx.context.adapter.findOne({
              model: "member",
              where: [{ field: "userId", value: user.id }],
            });
            if (existingMember) return;

            const slugBase = String(user.id)
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, "-")
              .slice(0, 40);
            const slug = `personal-${slugBase || "user"}`;

            const organization = await ctx.context.adapter.create({
              model: "organization",
              data: {
                name: `${user.name || "Personal"} Company`,
                slug,
                createdAt: new Date(),
                metadata: JSON.stringify({ kind: "personal" }),
              },
            });

            await ctx.context.adapter.create({
              model: "member",
              data: {
                organizationId: organization.id,
                userId: user.id,
                role: "admin",
                createdAt: new Date(),
              },
            });
          },
        },
      },
      session: {
        create: {
          before: async (session, ctx) => {
            if (!ctx || session.activeOrganizationId) return;

            const member = await ctx.context.adapter.findOne<{
              organizationId?: unknown;
            }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
            });
            const orgId = member?.organizationId;
            if (typeof orgId === "string" && orgId.length > 0) {
              return {
                data: {
                  ...session,
                  activeOrganizationId: orgId,
                },
              };
            }
          },
        },
      },
    },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: env.BETTER_AUTH_URL,
        },
      }),
      mcp({
        resource: env.MCP_RESOURCE_URL,
        loginPage: "/login",
        consentPage: "/consent",
        extensions: [{
          claims: {
            accessToken: async ({ ctx, sessionId, user }) => {
              let resolvedUserId = typeof user?.id === "string" && user.id.length > 0 ? user.id : undefined;

              if (sessionId) {
                const session = await ctx.context.adapter.findOne<{
                  activeOrganizationId?: unknown;
                  userId?: unknown;
                }>({
                  model: "session",
                  where: [{ field: "id", value: sessionId }],
                });
                const orgId = session?.activeOrganizationId;
                if (typeof orgId === "string" && orgId.length > 0) {
                  return { org_id: orgId };
                }
                if (!resolvedUserId && typeof session?.userId === "string" && session.userId.length > 0) {
                  resolvedUserId = session.userId;
                }
              }

              if (resolvedUserId) {
                const member = await ctx.context.adapter.findOne<{
                  organizationId?: unknown;
                }>({
                  model: "member",
                  where: [{ field: "userId", value: resolvedUserId }],
                });
                const orgId = member?.organizationId;
                if (typeof orgId === "string" && orgId.length > 0) {
                  return { org_id: orgId };
                }
              }

              return {};
            },
          },
        }],
      }),
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: createAllowlistedCimdFetcher(),
      }),
      organization({
        allowUserToCreateOrganization: false,
        creatorRole: "admin",
      }),
      sso({
        domainVerification: { enabled: true },
        // SSO proves identity only; new staff start as members, and role
        // changes stay an explicit server-side action.
        organizationProvisioning: { defaultRole: "member" },
      }),
    ],
    disabledPaths: ["/token"],
  };
}

export function createAuth(env: Env) {
  return betterAuth(getAuthOptions(env));
}
