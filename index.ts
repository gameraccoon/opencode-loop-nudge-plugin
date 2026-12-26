// OpenCode V2 server plugin entry point for loop-nudge.
import { Plugin } from "@opencode/plugin";
import { resolveOptions } from "./detect.ts";
import {
  createLoopState, evaluateBefore, recordAfter, resetTurn, forgetSession,
} from "./state.ts";

export default Plugin.define({
  id: "local.loop-nudge",
  async setup(ctx) {
    const opts = resolveOptions(ctx.options);
    const state = createLoopState();

    console.log(
      "[loop-nudge] loaded",
      JSON.stringify({
        mode: opts.mode,
        repeatCount: opts.repeatCount,
        maxPeriod: opts.maxPeriod,
        requireStagnantOutput: opts.requireStagnantOutput,
      }),
    );

    await ctx.tool.hook("execute.before", async (event) => {
      const decision = evaluateBefore(state, event, opts);
      if (decision.action === "block" || decision.action === "interrupt") {
        if (decision.action === "interrupt") {
          await ctx.session
            .interrupt({ sessionID: event.sessionID, resume: false })
            .catch(() => {});
        }
        throw new Error(decision.message);
      }
      if (decision.action === "nudge") {
        await ctx.session
          .synthetic({
            sessionID: event.sessionID,
            text: decision.message,
            description: "Loop guard nudge",
            metadata: { source: "loop-nudge", period: decision.period },
          })
          .catch((err) => {
            console.log(
              "[loop-nudge] synthetic failed",
              err instanceof Error ? err.message : String(err),
            );
          });
      }
    });

    await ctx.tool.hook("execute.after", (event) => {
      try {
        recordAfter(
          state,
          {
            tool: event.tool,
            sessionID: event.sessionID,
            id: event.id,
            status: event.status,
            result: event.status === "completed" ? event.result : undefined,
            error: event.status === "error" ? event.error : undefined,
          },
          opts,
        );
      } catch (err) {
        console.log(
          "[loop-nudge] recordAfter failed",
          err instanceof Error ? err.message : String(err),
        );
      }
    });

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.inbox.enqueued", "session.deleted"],
          signal: controller.signal,
        })) {
          try {
            if (event.type === "session.inbox.enqueued") {
              if (event.item.type === "user") {
                resetTurn(state, event.sessionID);
              }
            } else if (event.type === "session.deleted") {
              forgetSession(state, event.sessionID);
            }
          } catch {
            // Ignore per-event errors; keep the loop alive.
          }
        }
      } catch {
        // The subscription iterator throws on abort; exit cleanly.
      }
    })();

    return () => controller.abort();
  },
});
