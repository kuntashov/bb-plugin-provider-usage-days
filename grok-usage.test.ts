import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { readGrokUsage } from "./grok-usage.js";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const profile = { oidc_issuer: "https://cursor.com", user_id: "user", key: "secret", email: null };
const input = { accountEmail: "user@example.org", resetsAt: "2027-01-02T15:10:52Z" };
const read = () => readGrokUsage(input, new AbortController().signal);
const plan = { autoPercentUsed: 55.91, apiPercentUsed: 0, totalPercentUsed: 53 };
const summary = { billingCycleEnd: "2027-01-02T15:10:52.000Z", individualUsage: { plan } };

it("reads the independent Grok limits including zero, without returning credentials", async () => {
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ one: profile }));
  const request = vi.fn(async () => Response.json(summary));
  vi.stubGlobal("fetch", request);
  expect(await read()).toEqual({ grok: 55.91, other: 0 });
  expect(request).toHaveBeenCalledWith("https://cursor.com/api/usage-summary", expect.objectContaining({
    redirect: "error",
    headers: expect.objectContaining({ Cookie: "WorkosCursorSessionToken=user%3A%3Asecret" }),
  }));
});

it("does not send credentials from a different or ambiguous Grok profile", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  for (const profiles of [
    { one: { ...profile, oidc_issuer: "https://example.org" } },
    { one: { ...profile, email: "other@example.org" } },
    { one: profile, two: profile },
  ]) {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify(profiles));
    await expect(read()).rejects.toThrow("Could not read Grok");
  }
  expect(request).not.toHaveBeenCalled();
});

it("rejects mismatched periods, partial results and errors without leaking their content", async () => {
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ one: profile }));
  for (const response of [
    Response.json({ ...summary, billingCycleEnd: "2027-01-03T15:10:52Z" }),
    Response.json({ ...summary, individualUsage: { plan: { ...plan, apiPercentUsed: null } } }),
    new Response("secret", { status: 401 }),
  ]) {
    vi.stubGlobal("fetch", async () => response);
    await expect(read()).rejects.toThrow(/^Could not read Grok Build model limits\.$/);
  }
});
