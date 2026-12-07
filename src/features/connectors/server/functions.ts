// Connector catalog and validated commands for UI clients.

import { createServerFn } from "@tanstack/react-start";
import { zodValidator } from "@tanstack/zod-adapter";
import {
  connectorIdInputSchema,
  connectorOptionsSchema,
  updateConnectorInputSchema,
} from "../model";
import * as lifecycle from "./index";

export const listConnectors = createServerFn({ method: "GET" }).handler(() =>
  lifecycle.listConnectors(),
);

export const createConnector = createServerFn({ method: "POST" })
  .validator(zodValidator(connectorOptionsSchema))
  .handler(({ data }) => lifecycle.createConnector(data));

export const updateConnector = createServerFn({ method: "POST" })
  .validator(zodValidator(updateConnectorInputSchema))
  .handler(({ data }) => lifecycle.updateConnector(data.connectorId, data.options));

export const deleteConnector = createServerFn({ method: "POST" })
  .validator(zodValidator(connectorIdInputSchema))
  .handler(({ data }) => lifecycle.deleteConnector(data.connectorId));

/** Tagged dev tunnels the logged-in devtunnel account owns, for the add-connector picker. */
export const listConnectorTunnels = createServerFn({ method: "GET" }).handler(async () => {
  const { listConnectorTunnels } = await import("./devtunnel");
  return listConnectorTunnels();
});

/** The sandbox groups the az sign-in can run sandboxes in, which an ASG suggests. */
export const listSandboxGroups = createServerFn({ method: "GET" }).handler(async () => {
  const { listSandboxGroups } = await import("./nodes/suggestions");
  return listSandboxGroups();
});

/** The repositories the gh sign-in works in lately, which an ASG suggests. */
export const listRecentRepositories = createServerFn({ method: "GET" }).handler(async () => {
  const { listRecentRepositories } = await import("./nodes/suggestions");
  return listRecentRepositories();
});

/** The Airlock proxies set up on this machine, which an Airlock connector suggests. */
export const findAirlockHosts = createServerFn({ method: "GET" }).handler(async () => {
  const { findAirlockHosts } = await import("./nodes/suggestions");
  return findAirlockHosts();
});
