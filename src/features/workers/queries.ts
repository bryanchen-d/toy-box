import { queryOptions } from "@tanstack/react-query";
import { listSubSessionHistory, listSubSessionOutputs } from "./server/functions";

export const workerQueries = {
  /** The last week of sub sessions, refreshed while something shows it. */
  subSessionHistory: () =>
    queryOptions({
      queryKey: ["workers", "sub-session-history"] as const,
      queryFn: () => listSubSessionHistory(),
      staleTime: 0,
      refetchInterval: 15_000,
    }),

  outputsKey: () => ["workers", "outputs"] as const,
  teamOutputsKey: (teamId: string) => [...workerQueries.outputsKey(), teamId] as const,

  /** A team's sandbox outputs for review, newest first, which events keep current. */
  outputs: (teamId: string) =>
    queryOptions({
      queryKey: workerQueries.teamOutputsKey(teamId),
      queryFn: () => listSubSessionOutputs({ data: { teamId } }),
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    }),
};
