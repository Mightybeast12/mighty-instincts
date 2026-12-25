// OpenCode 2.6's result message (the tooling reviewer's backlog B37, its
// host check of 2026-12-25 on 2.6.7). The host now delivers a background
// subagent's result as `<background-result kind="subagent" sessionID="X"
// state="..." description="...">` where 2.3 sent `<subagent sessionID="X"
// state="...">`. Reading only the old tag, a skill review that launched a
// subagent never saw it report and could end only at the watchdog, logged
// "timed out", with no completion notice. The sibling mighty-reviewer
// lost every review's verdict the same way (its smoke test's section 43).
// The texts below are the ones the 2.6.7 server wrote.
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";

import { REVIEW_DEFAULTS, createReviewController, endsWithSubagentReport, pendingBackgroundSubagents } from "../lib/review.js";

const launchText = (id) =>
  `The subagent is working in the background (sessionID: ${id}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.`;
const launch = (id) => ({
  type: "assistant",
  agent: "build",
  content: [{ type: "tool", id: `tooluse_${id}`, name: "subagent", executed: false, state: { status: "completed", input: { agent: "general" }, content: [{ type: "text", text: launchText(id) }], metadata: {} } }],
});
const result = (id, state = "completed", description = "Review slice 1") => ({
  type: "synthetic",
  metadata: { source: "subagent", childID: id, agent: "general", state },
  text: `<background-result kind="subagent" sessionID="${id}" state="${state}" description="${description}">\nslice done by ${id}\n</background-result>`,
  description,
});
const idleMarker = { type: "idle", outcome: "succeeded" };
const say = (text) => ({ type: "assistant", agent: "build", content: [{ type: "text", text }] });
const shellResult = (attributes) => ({ type: "synthetic", text: `<background-result kind="shell" id="sh_1"${attributes} state="completed" command="sleep 5">\n(no output, exit code 0)\n</background-result>` });

function fakeEventBus() {
  const waiters = [];
  const queue = [];
  return {
    push(event) {
      if (waiters.length > 0) waiters.shift()(event);
      else queue.push(event);
    },
    subscribe() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
              return new Promise((resolve) => waiters.push((event) => resolve({ value: event, done: false })));
            },
          };
        },
      };
    },
  };
}

export async function run({ assert, waitFor, TEMP_ROOT }) {
  const one = launch("ses_c1");
  assert.deepEqual(pendingBackgroundSubagents([one]), ["ses_c1"], "2.6's launch text is read as a subagent out");
  assert.deepEqual(pendingBackgroundSubagents([one, idleMarker, result("ses_c1")]), [], "a 2.6 result message counts its subagent as reported");
  assert.deepEqual(pendingBackgroundSubagents([one, result("ses_c1", "running")]), ["ses_c1"], "one whose state is running is interim");
  assert.deepEqual(pendingBackgroundSubagents([one, { type: "synthetic", text: '<background-result kind="subagent" sessionID="ses_c1">\nx\n</background-result>' }]), ["ses_c1"], "one without a readable state is no report");
  assert.deepEqual(pendingBackgroundSubagents([one, shellResult(' sessionID="ses_c1"')]), ["ses_c1"], "a background shell job's result is not a subagent's, whatever attributes it carries");
  assert.deepEqual(pendingBackgroundSubagents([one, result("ses_c1", "completed", "slice > 2")]), [], "a > in the description does not hide the state");
  assert.deepEqual(
    pendingBackgroundSubagents([one, { type: "synthetic", text: '<background-result description="slice" state="completed" sessionID="ses_c1" kind="subagent">\nx\n</background-result>' }]),
    [],
    "and the attributes are read in any order",
  );
  assert.deepEqual(pendingBackgroundSubagents([one, result("ses_c1"), one]), ["ses_c1"], "a subagent relaunched after a 2.6 result is out again");
  assert.deepEqual(pendingBackgroundSubagents([one, result("ses_c1"), one, result("ses_c1")]), [], "until it reports again");
  assert.deepEqual(pendingBackgroundSubagents([one, { type: "synthetic", text: '<subagent sessionID="ses_c1" state="completed">\nx\n</subagent>' }]), [], "2.3's result message is still read");
  assert.equal(endsWithSubagentReport([one, idleMarker, result("ses_c1")]), true, "a 2.6 result the session has not answered yet is seen as one");
  assert.equal(endsWithSubagentReport([one, result("ses_c1"), say("Review written."), idleMarker]), false, "and not once the session has answered it (the host's idle marker after it is no message)");
  assert.equal(endsWithSubagentReport([one, shellResult("")]), false, "a shell job's result is no subagent's report waiting for an answer");

  // The controller: a review that launched a subagent on 2.6 finishes at
  // the idle after it answered the subagent's result, not at the watchdog.
  const reviewRoot = fsSync.mkdtempSync(path.join(TEMP_ROOT, "review-background-result-"));
  await fs.mkdir(path.join(reviewRoot, "skill-observations", "observation-log"), { recursive: true });
  await fs.writeFile(path.join(reviewRoot, "skill-observations", "observation-log", "0001-open.md"), "---\nstatus: open\n---\nbody\n", "utf8");
  const eventBus = fakeEventBus();
  let transcript = [{ type: "user", text: "review" }, launch("ses_child1"), say("Slice 1 is out."), idleMarker];
  let afterRunCalls = 0;
  const fakeCtx = {
    event: { subscribe: () => eventBus.subscribe() },
    session: {
      create: async () => ({ id: "ses_review_26" }),
      prompt: async () => ({}),
      synthetic: async () => ({}),
      context: async () => transcript,
      interrupt: async () => ({}),
    },
  };
  const controller = createReviewController(fakeCtx, { board: { observationsRoot: reviewRoot }, review: { ...REVIEW_DEFAULTS, enabled: false } }, {
    afterRun: async () => {
      afterRunCalls += 1;
    },
  });
  try {
    assert.equal((await controller.run({ force: true })).spawned, true);
    const lockPath = path.join(reviewRoot, "skill-observations", ".mighty-instincts", "review-lock.json");
    const runsLogPath = path.join(reviewRoot, "skill-observations", ".mighty-instincts", "review-runs.log");
    const idle = async () => {
      eventBus.push({ type: "session.idle", properties: { sessionID: "ses_review_26" } });
      await new Promise((resolve) => setTimeout(resolve, 150));
    };
    await idle();
    await fs.access(lockPath);
    assert.equal(afterRunCalls, 0, "an idle with a 2.6 background subagent still out does not finish the review");
    transcript = [...transcript, result("ses_child1")];
    await idle();
    await fs.access(lockPath);
    assert.equal(afterRunCalls, 0, "nor the idle before the session has answered its result");
    transcript = [...transcript, say("Review written."), idleMarker];
    eventBus.push({ type: "session.idle", properties: { sessionID: "ses_review_26" } });
    const lockRemoved = await waitFor(async () => {
      try {
        await fs.access(lockPath);
        return false;
      } catch {
        return true;
      }
    });
    assert.ok(lockRemoved, "the idle after the session answered the 2.6 result finishes the review");
    assert.equal(afterRunCalls, 1, "and afterRun runs once");
    const runsLog = await fs.readFile(runsLogPath, "utf8");
    assert.ok(runsLog.includes("finished session ses_review_26") && !runsLog.includes("timed out"), `logged as finished, not timed out: ${runsLog}`);
  } finally {
    controller.stop();
  }
}
