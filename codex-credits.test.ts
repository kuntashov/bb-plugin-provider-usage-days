import { afterEach, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { normalizeCodexCredits, readCodexCredits } from "./codex-credits.js";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const expected = { accountKey: "openai:chatgpt:w", accountEmail: "one@example.org" };
const signal = new AbortController().signal;
function session(email = expected.accountEmail, workspace = "w", exp = 4_102_444_800) {
  const payload = {
    exp,
    "https://api.openai.com/profile": { email },
    "https://api.openai.com/auth": { chatgpt_account_id: workspace },
  };
  return {
    auth_mode: "chatgpt",
    tokens: {
      account_id: workspace,
      access_token: "mock." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".mock",
    },
  };
}

it("uses the same session for matching and GET, rechecking each measurement", async () => {
  const first = session();
  const request = vi.fn().mockResolvedValue(Response.json({ available_count: 0, credits: [] }));
  vi.stubGlobal("fetch", request);
  vi.stubEnv("CODEX_HOME", undefined);
  const read = vi.mocked(readFile);
  read.mockResolvedValueOnce(JSON.stringify(first));
  expect(await readCodexCredits(expected, signal)).toEqual({ status: "ok", availableCount: 0, credits: [] });
  expect(read).toHaveBeenCalledExactlyOnceWith(join(homedir(), ".codex", "auth.json"), "utf8");
  expect(request).toHaveBeenCalledWith(
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
    {
      method: "GET", redirect: "error", signal: expect.any(AbortSignal),
      headers: { Authorization: "Bearer " + first.tokens.access_token, "ChatGPT-Account-Id": "w" },
    },
  );
  vi.stubEnv("CODEX_HOME", "  custom-home  ");
  for (const other of [
    session("other@example.org"), session(undefined, "another"), session(undefined, "w", 1),
    { ...first, tokens: { ...first.tokens, account_id: "another" } },
    { ...first, auth_mode: "apikey" }, {}, null,
  ]) {
    read.mockResolvedValueOnce(JSON.stringify(other));
    expect(await readCodexCredits(expected, signal)).toBeNull();
  }
  expect(read).toHaveBeenLastCalledWith(resolve("custom-home", "auth.json"), "utf8");
  expect(request).toHaveBeenCalledTimes(1);
});

it("sanitizes timeouts, HTTP and JSON errors", async () => {
  vi.mocked(readFile).mockResolvedValue(JSON.stringify(session()));
  const request = vi.fn()
    .mockRejectedValueOnce(new DOMException("private", "TimeoutError"))
    .mockResolvedValueOnce(new Response("private", { status: 401 }))
    .mockResolvedValueOnce(new Response("private"));
  vi.stubGlobal("fetch", request);
  for (let i = 0; i < 3; i++)
    expect(await readCodexCredits(expected, signal)).toEqual({
      status: "error", message: "Could not refresh reset credits.",
    });
});

const credit = {
  status: "available",
  id: "one",
  reset_type: "codex_rate_limits",
  expires_at: "2099-12-26T06:09:00.123456Z",
};

it("keeps a confirmed zero separate from malformed or missing data", () => {
  expect(normalizeCodexCredits({ available_count: 0, credits: [] })).toEqual({
    status: "ok", availableCount: 0, credits: [],
  });
  for (const body of [
    null,
    { credits: [] },
    { available_count: -1, credits: [] },
    { available_count: 1, credits: [{ ...credit, expires_at: "invalid" }] },
    { available_count: 0, credits: Array(201).fill(credit) },
  ]) {
    expect(normalizeCodexCredits(body)).toEqual({
      status: "error", message: "Could not refresh reset credits.",
    });
  }
});

it("returns only active Codex resets and drops unrelated fields", () => {
  expect(normalizeCodexCredits({
    available_count: 2,
    extra: "private",
    credits: [
      { ...credit, extra: "private" },
      { ...credit, id: "forever", expires_at: null },
      { ...credit, id: "expired", expires_at: "2020-01-01T00:00:00Z" },
      { ...credit, id: "spent", status: "used" },
      { ...credit, id: "other", reset_type: "other" },
    ],
  })).toEqual({
    status: "ok", availableCount: 2,
    credits: [
      { id: "one", expiresAt: credit.expires_at },
      { id: "forever", expiresAt: null },
    ],
  });
});
