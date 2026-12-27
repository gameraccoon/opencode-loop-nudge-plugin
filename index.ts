// OpenCode V2 server plugin entry point for loop-nudge.
import { Plugin } from "@opencode/plugin";
import { resolveOptions } from "./detect.ts";
import {
  createLoopState, evaluateBefore, recordAfter, handleSessionEvent,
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
      let decision: ReturnType<typeof evaluateBefore>;
      try {
        decision = evaluateBefore(state, event, opts);
      } catch (err) {
        console.log(
          "[loop-nudge] evaluateBefore failed",
          err instanceof Error ? err.message : String(err),
        );
        return;
      }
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
      if (decision.action === "compact") {
        await ctx.session
          .compact({ sessionID: event.sessionID })
          .catch((err) => {
            console.log(
              "[loop-nudge] compact failed",
              err instanceof Error ? err.message : String(err),
            );
          });
        // do NOT throw — the tool call runs, then compaction executes
        // at the next step boundary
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
            handleSessionEvent(state, event as any);
          } catch {
            // Keep the loop alive even if an envelope throws unexpectedly.
          }
        }
      } catch {
        // The subscription iterator throws on abort; exit cleanly.
      }
    })();

    return () => controller.abort();
  },
});
