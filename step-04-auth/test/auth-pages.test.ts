import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("auth page security headers", () => {
  it.each([
    {
      name: "login page",
      path: "/login?client_id=step-04-test-client",
      heading: "<h1>Sign in</h1>",
    },
    {
      name: "consent page",
      path: "/consent?client_id=step-04-test-client&scope=openid%20profile",
      heading: "<h1>Authorize MCP client</h1>",
    },
  ])("protects the $name with hardening headers", async ({ path, heading }) => {
    const response = await SELF.fetch(new Request(`https://learn-mcp-step-04.workers.dev${path}`));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");

    const html = await response.text();
    expect(html).toContain(heading);
  });
});

describe("auth page output encoding", () => {
  const payload = "</script><script>alert(1)</script>";
  const escapedPayload = "\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u003c/script\\u003e";

  it.each([
    {
      name: "login error_description",
      path: `/login?error_description=${encodeURIComponent(payload)}`,
      expected: `const ssoError = "${escapedPayload}";`,
    },
    {
      name: "login error",
      path: `/login?error=${encodeURIComponent(payload)}`,
      expected: `const ssoError = "${escapedPayload}";`,
    },
  ])("escapes script-breaking input on the $name", async ({ path, expected }) => {
    const response = await SELF.fetch(new Request(`https://learn-mcp-step-04.workers.dev${path}`));

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain(payload);
    expect(html).not.toContain("</script><script>");
    expect(html).toContain(expected);
  });

  it("does not render script-breaking input from the consent query", async () => {
    const response = await SELF.fetch(
      new Request(`https://learn-mcp-step-04.workers.dev/consent?client_id=${encodeURIComponent(payload)}&scope=${encodeURIComponent(payload)}`),
    );

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain(payload);
    expect(html).not.toContain("</script><script>");
  });
});
