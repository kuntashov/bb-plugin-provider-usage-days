import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { resetCreditsSchema, usageMeasurementSchema } from "./usage-source-contract.js";

export const naparnikId = "naparnik-relay";
export const naparnikName = "1С:Напарник";
export const usageHostContract = defineRpcContract({
  readCodexCredits: {
    input: z.strictObject({
      accountKey: z.string().startsWith("openai:chatgpt:"),
      accountEmail: z.string().min(1),
    }),
    output: resetCreditsSchema.nullable(),
  },
  hasRelayProfile: { input: z.strictObject({}), output: z.boolean() },
  readRelayUsage: {
    input: z.strictObject({ refresh: z.boolean() }),
    output: usageMeasurementSchema,
  },
});
