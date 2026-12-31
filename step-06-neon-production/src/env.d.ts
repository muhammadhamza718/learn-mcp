declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_URL: string;
    BETTER_AUTH_SECRET: string;
    MCP_RESOURCE_URL: string;
    HYPERDRIVE: Hyperdrive;
    /** Comma-separated IdP origins trusted only on SSO routes (for example internal OIDC/SAML identity providers). */
    SSO_TRUSTED_IDP_ORIGINS: string;
  }
}
