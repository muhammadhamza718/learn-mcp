export const ALLOWED_CIMD_RESOURCE_URLS = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://chatgpt.com/oauth/client.json",
  "https://chatgpt.com/oauth/jwks.json",
] as const;

const allowedUrls = new Set<string>(ALLOWED_CIMD_RESOURCE_URLS);

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

type CimdFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function createAllowlistedCimdFetcher(fetchImpl: CimdFetch = fetch): CimdFetch {
  return async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

    if (!allowedUrls.has(url)) {
      throw new TypeError("CIMD resource URL is not in the allowlist");
    }

    const response = await fetchImpl(url, {
      ...init,
      headers: new Headers(init?.headers),
      redirect: "manual",
    });

    if (response.redirected) {
      throw new TypeError("CIMD resource fetch followed a redirect");
    }

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      throw new TypeError(`CIMD resource redirect was refused (${response.status})`);
    }

    return response;
  };
}
