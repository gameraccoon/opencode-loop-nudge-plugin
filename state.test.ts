import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createLoopState, evaluateBefore, recordAfter, resetTurn } from "./state.ts";
import { DEFAULT_OPTIONS, resolveOptions } from "./detect.ts";

function step(state: any, opts: any, sid: string, id: string, tool: string, input: unknown, result = "ok") {
  const d = evaluateBefore(state, { tool, sessionID: sid, id, input }, opts);
  if (d.action === "allow" || d.action === "nudge") {
    recordAfter(state, { tool, sessionID: sid, id, status: "completed", result }, opts);
  }
  return d.action;
}

describe("period-1 loop and escalation", () => {
  it("nudges then blocks then interrupts", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo *.ts" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "p1", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "p1", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "interrupt"]);
  });
});

describe("near-identical commands", () => {
  it("clusters line-number variants", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const actions = ["grep asdf:10", "grep asdf:20", "grep asdf:30"].map((cmd, i) =>
      step(state, opts, "c1", `n${i}`, "shell", { command: cmd }, "hit"));
    assert.equal(actions[2], "nudge");
  });
});

describe("alternating cycles", () => {
  it("detects period-2 cycle", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const cmds = ["A", "B", "A", "B", "A", "B"];
    const actions = cmds.map((c, i) =>
      step(state, opts, "c1", `x${i}`, "shell", { command: c }, `r-${c}`));
    assert.equal(actions[5], "nudge");
  });

  it("detects period-3 cycle", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const cmds = ["A", "B", "C"].flatMap(() => ["A", "B", "C"]);
    const actions = cmds.map((c, i) =>
      step(state, opts, "c1", `y${i}`, "shell", { command: c }, `r-${c}`));
    assert.equal(actions[8], "nudge");
  });

  it("detects period-4 cycle", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const cmds = ["A", "B", "C", "D"].flatMap(() => ["A", "B", "C", "D"]);
    const actions = cmds.map((c, i) =>
      step(state, opts, "c1", `z${i}`, "shell", { command: c }, `r-${c}`));
    assert.equal(actions[11], "nudge");
  });
});

describe("progress gate", () => {
  it("different results keep allowing", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const actions = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "g1", `p${i}`, "shell", { command: "grep foo" }, `out${i}`));
    assert.deepEqual(actions, ["allow", "allow", "allow", "allow"]);
  });

  it("mutation resets stagnation", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const grep = { command: "grep foo" };
    const actions = [
      ...Array.from({ length: 2 }, (_, i) => step(state, opts, "g1", `m${i}`, "shell", grep, "hit")),
      step(state, opts, "g1", "m2", "edit", { path: "a.ts" }, "ok"),
      ...Array.from({ length: 2 }, (_, i) => step(state, opts, "g1", `n${i}`, "shell", grep, "hit")),
    ];
    assert.ok(!actions.includes("nudge") && !actions.includes("block"));
    assert.equal(step(state, opts, "g1", "n2", "shell", grep, "hit"), "nudge");
  });
});

describe("modes and exemptions", () => {
  it("advisory never blocks", () => {
    const state = createLoopState();
    const opts = resolveOptions({ mode: "advisory" });
    const actions = Array.from({ length: 5 }, (_, i) =>
      step(state, opts, "m1", `a${i}`, "shell", { command: "grep foo" }, "hit"));
    assert.ok(!actions.includes("block"));
    assert.ok(actions.includes("nudge"));
  });

  it("block mode blocks on detection", () => {
    const state = createLoopState();
    const opts = resolveOptions({ mode: "block" });
    const actions = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "m1", `b${i}`, "shell", { command: "grep foo" }, "hit"));
    assert.equal(actions[2], "block");
  });

  it("exempt commands always allow", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const actions = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "m1", `s${i}`, "shell", { command: "sleep 5" }, "hit"));
    assert.deepEqual(actions, ["allow", "allow", "allow", "allow"]);
  });
});

describe("session isolation and reset", () => {
  it("sessions are isolated and resetTurn clears one", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo" };
    const child = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "child", `c${i}`, "shell", input, "hit"));
    assert.equal(child[2], "nudge");
    assert.equal(step(state, opts, "parent", "p0", "shell", input, "hit"), "allow");
    resetTurn(state, "child");
    assert.equal(step(state, opts, "child", "c9", "shell", input, "hit"), "allow");
  });
});