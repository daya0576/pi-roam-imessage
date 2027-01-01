import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryId, SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import { compactionReply } from "../Worker/compaction.ts";

test("a queued summary must be written before reporting success", async () => {
  const submissionId = 42 as SubmissionId;
  const outcome = { status: "completed", result: { submissionId } } as const;
  const pending = Promise.withResolvers<boolean>();
  let replied = false;
  const result = compactionReply(outcome, (id) => {
    assert.equal(id, submissionId);
    return pending.promise;
  }).then((text) => {
    replied = true;
    return text;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replied, false);
  pending.resolve(true);
  assert.equal(await result, "Context compaction completed.");
  assert.equal(await compactionReply(outcome, async () => false), "Context compaction failed.");
});

test("only a written entry counts as success and errors stay private", async () => {
  const reply = (outcome: Parameters<typeof compactionReply>[0]) =>
    compactionReply(outcome, async () => assert.fail("unexpected write"));
  assert.equal(
    await reply({ status: "completed", result: { entryId: 1 as EntryId } }),
    "Context compaction completed.",
  );
  assert.equal(await reply({ status: "completed", result: {} }), "Nothing to compact yet.");
  assert.equal(await reply({ status: "aborted" }), "Context compaction cancelled.");
  for (const status of ["failed", "faulted"] as const) {
    assert.equal(
      await reply({ status, error: { message: "PRIVATE_DETAIL" } }),
      "Context compaction failed.",
    );
  }
  assert.equal(
    await reply({ status: "orphaned", reason: "PRIVATE_DETAIL" }),
    "Context compaction failed.",
  );
});
