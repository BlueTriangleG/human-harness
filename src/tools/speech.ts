// The phone line's own two tools (#0099): only the speech region has them (src/speech/line.ts decides what they do).
// hand_off gives work to main; end_call hangs up, let through only when he said he is going.
import { z } from "zod";
import type { ToolDef } from "../kernel/types.ts";
import { T } from "../lang/index.ts";

export interface SpeechToolCtx {
  /** what the tool answers: handed over, or kept because main cannot be woken now */
  handOff: (what: string, why: string, urgent: boolean) => string;
  /** what the tool answers: hung up, or not (he did not say he is going). The reason is the one the model gave (only when `reasons` lets it) */
  endCall: (reason?: string) => string;
  /** #0152: the reasons end_call takes (the fast recipe and a runner); not given: end_call has none, as it always had */
  reasons?: readonly string[];
}

export function speechTools(c: SpeechToolCtx): ToolDef[] {
  return [
    {
      name: "hand_off",
      description: T.hand_off.description,
      shape: {
        what: z.string().describe(T.hand_off.params.what),
        why: z.string().optional().describe(T.hand_off.params.why),
        urgent: z.boolean().optional().describe(T.hand_off.params.urgent),
      },
      handler: async (a) => c.handOff(String(a.what), a.why === undefined ? "" : String(a.why), a.urgent === true),
    },
    c.reasons?.length ? {
      name: "end_call",
      description: T.end_call.describedWithReason,
      shape: { reason: z.enum(c.reasons as [string, ...string[]]).optional().describe(T.end_call.params.reason) },   // no reason: bye, as before
      handler: async (a) => c.endCall(typeof a.reason === "string" ? a.reason : undefined),
    } : {
      name: "end_call",
      description: T.end_call.description,
      shape: {},
      handler: async () => c.endCall(),
    },
  ];
}
