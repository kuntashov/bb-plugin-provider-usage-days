import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function readGrokUsage(
  { accountEmail, resetsAt }: { accountEmail: string; resetsAt: string },
  signal: AbortSignal,
) {
  try {
    const home = process.env.GROK_HOME || join(homedir(), ".grok");
    const profiles = Object.values(JSON.parse(await readFile(join(home, "auth.json"), "utf8")));
    const profile = profiles[0];
    if (
      profiles.length !== 1 || typeof profile !== "object" || !profile ||
      !("oidc_issuer" in profile) || profile.oidc_issuer !== "https://cursor.com" ||
      !("user_id" in profile) || typeof profile.user_id !== "string" || !profile.user_id ||
      !("key" in profile) || typeof profile.key !== "string" || !profile.key
    ) throw new Error();
    // Unified Grok CLI can store a null email even when whoami reports one.
    if ("email" in profile && profile.email != null &&
        (typeof profile.email !== "string" ||
         profile.email.toLowerCase() !== accountEmail.toLowerCase())) throw new Error();
    const { user_id, key } = profile;
    const response = await fetch("https://cursor.com/api/usage-summary", {
      headers: {
        Accept: "application/json",
        Cookie: `WorkosCursorSessionToken=${encodeURIComponent(user_id)}%3A%3A${encodeURIComponent(key)}`,
      },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) throw new Error();
    const { billingCycleEnd, individualUsage } = await response.json();
    if (typeof billingCycleEnd !== "string" ||
        Date.parse(billingCycleEnd) !== Date.parse(resetsAt)) throw new Error();
    const { autoPercentUsed, apiPercentUsed } = individualUsage.plan;
    if (![autoPercentUsed, apiPercentUsed].every((v) => Number.isFinite(v) && v >= 0))
      throw new Error();
    return { grok: autoPercentUsed, other: apiPercentUsed };
  } catch {
    throw new Error("Could not read Grok Build model limits.");
  }
}
