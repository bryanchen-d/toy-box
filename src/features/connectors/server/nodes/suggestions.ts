// What the owner's sign-ins and this machine already know, which the add-connector dialog offers
// as an ASG's or Airlock connector's settings: the sandbox groups the az sign-in can run sandboxes
// in, the repositories the gh sign-in works in lately, and the Airlock proxies set up here.

import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AzureCliCredential } from "@azure/identity";
import { z } from "zod";
import type { AsgNode } from "../../model";
import { githubToken } from "./transport";

const ARM = "https://management.azure.com";
const SANDBOX_GROUPS =
  "resources | where type =~ 'microsoft.app/sandboxgroups' | project id, name, resourceGroup, location, subscriptionId | order by name asc";
/** Every data action an ASG's link performs in its group, which the sign-in's roles must grant. */
const ASG_DATA_ACTIONS = [
  "sandboxes/read",
  "sandboxes/write",
  "sandboxes/delete",
  "sandboxes/resume/action",
  "sandboxes/executeShellCommand/action",
  "sandboxes/files/write",
  "sandboxes/egresspolicy/write",
  "sandboxes/portforward/stream/action",
  "secrets/write",
  "secrets/delete",
].map((action) => `Microsoft.App/sandboxGroups/${action}`);
/** Events of the gh sign-in's own work in a repository, which it can push to. */
const WORK_EVENTS = new Set(["PushEvent", "PullRequestEvent", "CreateEvent"]);
const RECENT_REPOSITORIES = 10;
/** Airlock's agent host port unless its config.json names another. */
const AIRLOCK_AGENT_HOST_PORT = 8445;

/** An Airlock proxy set up on this machine, and whether its agent host is on. */
export type AirlockHost = { url: string; tokenFile: string; enabled: boolean };

/** The sandbox groups the az sign-in can run sandboxes in, by name. */
export async function listSandboxGroups(): Promise<AsgNode["group"][]> {
  const { token } = await new AzureCliCredential().getToken(`${ARM}/.default`);
  const arm = (path: string, body?: unknown) =>
    fetchJson(`${ARM}${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  const { data: groups } = resourceGraphSchema.parse(
    await arm("/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01", {
      query: SANDBOX_GROUPS,
    }),
  );
  const usable = await Promise.all(
    groups.map(async ({ id }) =>
      runsSandboxes(
        permissionsSchema.parse(
          await arm(`${id}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`),
        ).value,
      ),
    ),
  );
  return groups
    .filter((_, index) => usable[index])
    .map(({ subscriptionId, resourceGroup, name, location }) => ({
      subscriptionId,
      resourceGroup,
      name,
      region: location,
    }));
}

/**
 * Whether the sign-in's roles at a group grant every data action an ASG needs: each one granted by
 * some role that doesn't also exclude it.
 */
export function runsSandboxes(
  permissions: { dataActions: string[]; notDataActions: string[] }[],
): boolean {
  return ASG_DATA_ACTIONS.every((action) =>
    permissions.some(
      ({ dataActions, notDataActions }) =>
        matches(dataActions, action) && !matches(notDataActions, action),
    ),
  );
}

function matches(patterns: string[], action: string): boolean {
  return patterns.some((pattern) =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
      "i",
    ).test(action),
  );
}

/** The repositories the gh sign-in pushed to or opened pull requests on lately, latest first. */
export async function listRecentRepositories(): Promise<string[]> {
  const headers = {
    authorization: `Bearer ${await githubToken()}`,
    accept: "application/vnd.github+json",
  };
  const github = (path: string) => fetchJson(`https://api.github.com${path}`, { headers });
  const { login } = z.object({ login: z.string() }).parse(await github("/user"));
  return recentRepositories(
    eventsSchema.parse(await github(`/users/${login}/events?per_page=100`)),
  );
}

/** The repositories of the sign-in's own work among its events, which come latest first. */
export function recentRepositories(events: { type: string; repo: { name: string } }[]): string[] {
  const worked = events.filter(({ type }) => WORK_EVENTS.has(type)).map(({ repo }) => repo.name);
  return [...new Set(worked)].slice(0, RECENT_REPOSITORIES);
}

/**
 * The Airlock proxies set up on this machine, those whose agent host is on first: in
 * `$AIRLOCK_HOME`, in this account's home, or in a running WSL distro's homes.
 */
export async function findAirlockHosts(): Promise<AirlockHost[]> {
  const folders = new Set(
    [process.env.AIRLOCK_HOME, join(homedir(), ".airlock"), ...(await wslAirlockFolders())].filter(
      (folder): folder is string => Boolean(folder),
    ),
  );
  const hosts = await Promise.all(
    [...folders].map((folder) =>
      Bun.file(join(folder, "config.json"))
        .json()
        .then((config) => [airlockHost(folder, config)])
        .catch(() => []),
    ),
  );
  return hosts.flat().sort((left, right) => Number(right.enabled) - Number(left.enabled));
}

/** The agent host an Airlock folder's config.json sets up, and the token file beside it. */
export function airlockHost(folder: string, config: unknown): AirlockHost {
  const { agentHost } = airlockConfigSchema.parse(config);
  return {
    url: `ws://127.0.0.1:${agentHost?.port ?? AIRLOCK_AGENT_HOST_PORT}`,
    tokenFile: join(folder, "agent-host-token"),
    enabled: agentHost?.enabled === true,
  };
}

/** Airlock's folder in each home of each running WSL distro, as Windows reaches it. */
async function wslAirlockFolders(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  const folders = await Promise.all(
    (await runningWslDistros()).map(async (distro) => {
      const root = `\\\\wsl.localhost\\${distro}`;
      const users = await readdir(join(root, "home")).catch(() => []);
      return [
        ...users.map((user) => join(root, "home", user, ".airlock")),
        join(root, "root", ".airlock"),
      ];
    }),
  );
  return folders.flat();
}

/** Distros that aren't running hold no running proxy, and looking would start them. */
async function runningWslDistros(): Promise<string[]> {
  let child;
  try {
    child = Bun.spawn(["wsl.exe", "--list", "--quiet", "--running"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return [];
  }
  const [output, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    child.exited,
  ]);
  if (code !== 0) return [];
  // wsl.exe writes UTF-16.
  return new TextDecoder("utf-16le")
    .decode(output)
    .split(/\r?\n/)
    .map((name) => name.replace(/\0/g, "").trim())
    .filter(Boolean);
}

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(
      `${new URL(url).host} answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
    );
  }
  return response.json();
}

const resourceGraphSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      resourceGroup: z.string(),
      location: z.string(),
      subscriptionId: z.string(),
    }),
  ),
});

const permissionsSchema = z.object({
  value: z.array(
    z.object({
      dataActions: z.array(z.string()).default([]),
      notDataActions: z.array(z.string()).default([]),
    }),
  ),
});

const eventsSchema = z.array(z.object({ type: z.string(), repo: z.object({ name: z.string() }) }));

const airlockConfigSchema = z.object({
  agentHost: z
    .object({ port: z.number().int().min(1).max(65_535), enabled: z.boolean() })
    .partial()
    .optional(),
});
