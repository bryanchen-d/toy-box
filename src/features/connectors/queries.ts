import { queryOptions } from "@tanstack/react-query";
import {
  findAirlockHosts,
  listConnectors,
  listConnectorTunnels,
  listRecentRepositories,
  listSandboxGroups,
} from "./server/functions";

export const connectorQueries = {
  listKey: () => ["connectors", "list"] as const,

  list: () =>
    queryOptions({
      queryKey: connectorQueries.listKey(),
      queryFn: listConnectors,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    }),

  tunnels: () =>
    queryOptions({
      queryKey: ["connectors", "tunnels"] as const,
      queryFn: listConnectorTunnels,
      staleTime: 30_000,
      retry: false,
    }),

  sandboxGroups: () =>
    queryOptions({
      queryKey: ["connectors", "sandboxGroups"] as const,
      queryFn: listSandboxGroups,
      staleTime: 30_000,
      retry: false,
    }),

  recentRepositories: () =>
    queryOptions({
      queryKey: ["connectors", "recentRepositories"] as const,
      queryFn: listRecentRepositories,
      staleTime: 30_000,
      retry: false,
    }),

  airlockHosts: () =>
    queryOptions({
      queryKey: ["connectors", "airlockHosts"] as const,
      queryFn: findAirlockHosts,
      staleTime: 30_000,
      retry: false,
    }),
};
