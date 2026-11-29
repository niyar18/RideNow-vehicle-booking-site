import { createHash } from "node:crypto";
import { H3_DISPATCH_POLICY } from "@/lib/dispatchRanking";

/** Select policy once at ride creation. Invalid/missing cohort config stays legacy. */
export function initialDispatchPolicy(input: {
  passengerId: string; scheduled: boolean; enabled?: string; percentage?: string;
}) {
  const configured = input.percentage ?? "";
  if (input.scheduled || !input.passengerId || input.enabled !== "true" ||
      !/^(?:0|[1-9]\d?|100)$/.test(configured)) return "v1";
  const bucket = createHash("sha256").update("jaatri-h3-v1:" + input.passengerId).digest().readUInt32BE(0) / 2 ** 32;
  return bucket < Number(configured) / 100 ? H3_DISPATCH_POLICY : "v1";
}
