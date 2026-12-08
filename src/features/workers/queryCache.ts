import type { QueryClient } from "@tanstack/react-query";
import type { WorkspaceEvent } from "@workspace/model/events";
import type { SubSessionOutput } from "./model/outputs";
import { workerQueries } from "./queries";

/** Puts a changed output in its team's loaded list, newest first. */
export function applySubSessionOutputEvent(queryClient: QueryClient, event: WorkspaceEvent): void {
  if (event.type !== "sub_session_output.upserted") return;
  const { output } = event;
  queryClient.setQueryData<SubSessionOutput[]>(
    workerQueries.teamOutputsKey(output.teamId),
    (outputs) =>
      outputs &&
      [output, ...outputs.filter(({ id }) => id !== output.id)].sort(
        (left, right) => right.id - left.id,
      ),
  );
  // Replace an overlapping snapshot with a read started after the committed change.
  void queryClient.refetchQueries({
    queryKey: workerQueries.teamOutputsKey(output.teamId),
    predicate: ({ state }) => state.fetchStatus === "fetching",
  });
}

export function invalidateSubSessionOutputQueries(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workerQueries.outputsKey() });
}
