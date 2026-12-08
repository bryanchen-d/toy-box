import { mutationOptions } from "@tanstack/react-query";
import type { CancelWorkerInput, SpawnWorkerInput } from "./model";
import type { DecideOutputInput } from "./model/outputs";
import { applySubSessionOutputEvent } from "./queryCache";
import { cancelWorker, decideSubSessionOutput, spawnWorker } from "./server/functions";

export const workerMutations = {
  spawn: mutationOptions({
    mutationFn: (input: SpawnWorkerInput) => spawnWorker({ data: input }),
  }),
  cancel: mutationOptions({
    mutationFn: (input: CancelWorkerInput) => cancelWorker({ data: input }),
  }),
  /** The user hands a sandbox output to an agent, or rejects it. */
  decideOutput: mutationOptions({
    mutationFn: (input: DecideOutputInput) => decideSubSessionOutput({ data: input }),
    onSuccess: (output, _input, _onMutateResult, { client }) =>
      applySubSessionOutputEvent(client, { type: "sub_session_output.upserted", output }),
  }),
};
