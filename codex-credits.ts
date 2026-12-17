import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { UsageMeasurement } from "./usage-source-contract.js";

const sessionSchema = z.object({
  auth_mode: z.literal("chatgpt").optional(),
  OPENAI_API_KEY: z.null().optional(),
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().min(1).optional(),
  }),
});

const claimsSchema = z.object({
  exp: z.number(),
  email: z.string().min(1).optional(),
  "https://api.openai.com/profile": z.object({ email: z.string().min(1) }).optional(),
  "https://api.openai.com/auth": z.object({
    chatgpt_account_id: z.string().min(1),
    chatgpt_account_is_fedramp: z.boolean().optional(),
  }),
});

async function matchingSession(accountKey: string, accountEmail: string) {
  const home = resolve(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
  const file = await readFile(join(home, "auth.json"), "utf8");
  const { tokens } = sessionSchema.parse(JSON.parse(file));
  const parts = tokens.access_token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  const claims = claimsSchema.parse(JSON.parse(Buffer.from(parts[1], "base64url").toString()));
  const auth = claims["https://api.openai.com/auth"];
  const accountId = auth.chatgpt_account_id;
  // BB's key identifies a workspace. Match the member using the same access token.
  if (
    auth.chatgpt_account_is_fedramp ||
    claims.exp * 1000 <= Date.now() ||
    (tokens.account_id !== undefined && tokens.account_id !== accountId) ||
    accountKey !== `openai:chatgpt:${accountId}` ||
    accountEmail !== (claims.email ?? claims["https://api.openai.com/profile"]?.email)
  ) return null;
  return { accountId, token: tokens.access_token };
}

export async function readCodexCredits(
  { accountKey, accountEmail }: { accountKey: string; accountEmail: string },
  signal: AbortSignal,
): Promise<NonNullable<UsageMeasurement["resetCredits"]> | null> {
  const session = await matchingSession(accountKey, accountEmail).catch(() => null);
  if (!session) return null;
  try {
    const response = await fetch("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${session.token}`,
        "ChatGPT-Account-Id": session.accountId,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) throw new Error();
    return normalizeCodexCredits(await response.json());
  } catch {
    return { status: "error", message: "Could not refresh reset credits." };
  }
}

const responseSchema = z.object({
  available_count: z.number().int().nonnegative(),
  credits: z.array(z.object({
    id: z.string().min(1),
    status: z.string(),
    reset_type: z.string(),
    expires_at: z.iso.datetime({ offset: true }).nullable(),
  })).max(200),
});

export function normalizeCodexCredits(
  value: unknown,
): NonNullable<UsageMeasurement["resetCredits"]> {
  const result = responseSchema.safeParse(value);
  if (!result.success)
    return { status: "error", message: "Could not refresh reset credits." };
  const details = result.data;
  return {
    status: "ok",
    availableCount: details.available_count,
    credits: details.credits
      .filter((c) => c.status === "available" && c.reset_type === "codex_rate_limits" &&
        (c.expires_at === null || Date.parse(c.expires_at) > Date.now()))
      .map((c) => ({ id: c.id, expiresAt: c.expires_at })),
  };
}
