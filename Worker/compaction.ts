import type {
  CompactionResult,
  TaskOutcome,
  SubmissionId,
} from "@earendil-works/pi-roam/v1/worker";

export async function compactionReply(
  outcome: TaskOutcome<CompactionResult>,
  written: (id: SubmissionId) => Promise<boolean>,
): Promise<string> {
  if (outcome.status === "aborted") return "Context compaction cancelled.";
  if (outcome.status !== "completed") return "Context compaction failed.";
  const { entryId, submissionId } = outcome.result;
  if (entryId === undefined) {
    if (submissionId === undefined) return "Nothing to compact yet.";
    // A busy conversation can queue the summary, then discard it as stale.
    if (!(await written(submissionId))) return "Context compaction failed.";
  }
  return "Context compaction completed.";
}
