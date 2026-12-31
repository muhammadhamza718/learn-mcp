import { describe, expect, it, vi } from "vitest";
import { ALLOWED_CIMD_RESOURCE_URLS, createAllowlistedCimdFetcher } from "../src/cimd-fetch";

type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const metadataUrl = ALLOWED_CIMD_RESOURCE_URLS[0];
const jwksUrl = ALLOWED_CIMD_RESOURCE_URLS[2];

function statusResponse(status: number): Response {
  return new Response(null, {
    status,
    headers: {
      etag: '"metadata-v1"',
      "last-modified": "Sat, 19 Dec 2026 00:00:00 GMT",
    },
  });
}

describe("allowlisted CIMD resource fetcher", () => {
  it("allows each known Claude and ChatGPT resource URL", async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () => new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    for (const url of ALLOWED_CIMD_RESOURCE_URLS) {
      await expect(fetchResource(url)).resolves.toBeInstanceOf(Response);
    }

    expect(fetchImpl).toHaveBeenCalledTimes(ALLOWED_CIMD_RESOURCE_URLS.length);
  });

  it("refuses URLs that are not explicitly allowed", async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () => new Response("{}"));
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    await expect(fetchResource("https://example.com/client.json")).rejects.toThrow(
      /not in the allowlist/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("passes method, headers, redirect mode, and abort signal to fetch", async () => {
    const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const fetchImpl: FetchImpl = async (input, init) => {
      calls.push({ input, init });
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const controller = new AbortController();
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    await fetchResource(metadataUrl, {
      method: "HEAD",
      headers: { "If-None-Match": '"metadata-v1"' },
      signal: controller.signal,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe(metadataUrl);
    expect(calls[0]?.init?.method).toBe("HEAD");
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(calls[0]?.init?.signal).toBe(controller.signal);
    expect(new Headers(calls[0]?.init?.headers).get("If-None-Match")).toBe('"metadata-v1"');
  });

  it.each([301, 302, 303, 307, 308])("refuses HTTP %i redirects", async (status) => {
    const fetchImpl = vi.fn<FetchImpl>(async () => statusResponse(status));
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    await expect(fetchResource(metadataUrl)).rejects.toThrow(/redirect was refused/);
  });

  it("allows a 304 revalidation response to reach the CIMD plugin", async () => {
    const response = statusResponse(304);
    const fetchImpl = vi.fn<FetchImpl>(async () => response);
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    await expect(fetchResource(metadataUrl, {
      headers: { "If-None-Match": '"metadata-v1"' },
    })).resolves.toBe(response);
    expect(response.headers.get("etag")).toBe('"metadata-v1"');
  });

  it("allows a conditional revalidation of the ChatGPT JWKS resource", async () => {
    const response = statusResponse(304);
    const fetchImpl = vi.fn<FetchImpl>(async () => response);
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    await expect(fetchResource(jwksUrl, {
      headers: { "If-Modified-Since": "Sat, 19 Dec 2026 00:00:00 GMT" },
    })).resolves.toBe(response);
  });

  it("refuses a response that was already redirected", async () => {
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, "redirected", { value: true });
    const fetchImpl = vi.fn<FetchImpl>(async () => response);
    const fetchResource = createAllowlistedCimdFetcher(fetchImpl);

    await expect(fetchResource(metadataUrl)).rejects.toThrow(/followed a redirect/);
  });
});
