// An ASG node's Azure sandbox group, as its link uses it. This is the only code that talks to
// the sandbox service, with the owner's az sign-in; tests stand a fake in for it.

import { AzureCliCredential } from "@azure/identity";
import {
  SandboxGroupClient,
  endpointForRegion,
  type PortForwardSession,
} from "@azure/containerapps-sandbox";
import type { AsgNode } from "../../model";
import type { EgressPolicy } from "./sandboxEgress";

export type SandboxGroup = {
  /** The microVM carrying these labels, if there is one. */
  find(labels: Record<string, string>): Promise<{ id: string; state?: string } | undefined>;
  /** Creates a microVM behind `egress`, which installs the egress proxy's certificate. */
  create(labels: Record<string, string>, egress: EgressPolicy): Promise<string>;
  state(id: string): Promise<string | undefined>;
  resume(id: string): Promise<void>;
  /** Runs a shell command as root and waits for it to finish. */
  exec(id: string, command: string): Promise<{ exitCode: number; stdout: string }>;
  writeFile(id: string, path: string, content: string, mode: number): Promise<void>;
  setEgress(id: string, egress: EgressPolicy): Promise<void>;
  setSecret(secretId: string, values: Record<string, string>): Promise<void>;
  deleteSecret(secretId: string): Promise<void>;
  delete(id: string): Promise<void>;
  /** A TCP stream to a port inside the microVM, through the data plane. */
  portForward(id: string, port: number): Promise<PortForwardSession>;
};

/** Enough to build and test a typical repository. */
const RESOURCES = { cpu: "2000m", memory: "4096Mi", disk: "20Gi" };

export function azureSandboxGroup(group: AsgNode["group"]): SandboxGroup {
  const client = new SandboxGroupClient(
    new AzureCliCredential(),
    endpointForRegion(group.region),
    group.subscriptionId,
    group.resourceGroup,
    group.name,
  );
  return {
    async find(labels) {
      for await (const sandbox of client.sandboxes.list({ labels })) {
        return { id: sandbox.id, state: sandbox.state };
      }
      return undefined;
    },
    async create(labels, egress) {
      const sandbox = await client.sandboxes.create({
        sourcesRef: { diskImage: { name: "ubuntu", isPublic: true } },
        resources: RESOURCES,
        labels,
        // It runs until its connector is renamed, moves group, or is deleted, which deletes it. A suspended microVM resumes
        // with a stale egress certificate under full inspection (azure-container-apps#1749).
        lifecycle: { autoSuspend: { enabled: false }, autoDelete: { enabled: false } },
        egressPolicy: egress,
      });
      return sandbox.id;
    },
    async state(id) {
      return (await client.sandboxes.get(id)).state;
    },
    async resume(id) {
      await client.sandboxes.resume(id);
    },
    async exec(id, command) {
      const result = await client.sandboxes.exec(id, { command });
      return { exitCode: result.exitCode, stdout: `${result.stdout ?? ""}${result.stderr ?? ""}` };
    },
    async writeFile(id, path, content, mode) {
      await client.sandboxes.writeFile(id, path, Buffer.from(content), { createDirs: true, mode });
    },
    async setEgress(id, egress) {
      await client.sandboxes.setEgressPolicy(id, egress);
    },
    async setSecret(secretId, values) {
      await client.secrets.upsert(secretId, values);
    },
    async deleteSecret(secretId) {
      await client.secrets.delete(secretId);
    },
    async delete(id) {
      await client.sandboxes.delete(id);
    },
    portForward(id, port) {
      return client.sandboxes.startPortForward(id, port);
    },
  };
}
