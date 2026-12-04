import { describe, expect, test } from "bun:test";
import {
  compactSidebarPanels,
  readWorkspaceLayout,
  rememberTeamAside,
  serializeWorkspaceLayout,
  setSidebarPanelExpanded,
} from "./layoutPrefs";

const defaultLayout = {
  sidebarWidth: 280,
  terminalSize: 30,
  sidebarCollapsed: false,
  terminalOpen: false,
  panels: { teams: true, sessions: true, apps: false, automations: false, connectors: false },
  hyperOpen: false,
  hyperPosition: { x: 24, y: 24 },
  teamAsides: {},
  teamAsideSizes: {},
  teamComposerTray: false,
};

function cookieFor(value: unknown): string {
  return `agent_teams_layout=${encodeURIComponent(JSON.stringify(value))}`;
}

function cookieValue(cookie: string): unknown {
  const value = cookie.slice(cookie.indexOf("=") + 1, cookie.indexOf(";"));
  return JSON.parse(decodeURIComponent(value));
}

describe("workspace layout", () => {
  test("uses product defaults when no preferences are stored", () => {
    expect(readWorkspaceLayout()).toEqual(defaultLayout);
    expect(cookieValue(serializeWorkspaceLayout(defaultLayout))).toEqual({});
  });

  test("round-trips one cookie containing only non-default preferences", () => {
    const cookie = serializeWorkspaceLayout({
      ...defaultLayout,
      sidebarWidth: 320,
      terminalSize: 42,
      sidebarCollapsed: true,
      terminalOpen: true,
      panels: { teams: true, sessions: false, apps: true, automations: false, connectors: false },
      hyperOpen: true,
      hyperPosition: { x: 120, y: 80 },
      teamPanel: "tasks",
      teamAsides: { a: { panel: "tasks", thread: 12, maximized: true }, b: {} },
      teamAsideSizes: { thread: 40 },
      teamComposerTray: true,
    });

    expect(cookieValue(cookie)).toEqual({
      sidebarWidth: 320,
      terminalSize: 42,
      sidebarCollapsed: true,
      terminalOpen: true,
      panels: { sessions: false, apps: true },
      hyperOpen: true,
      hyperPosition: { x: 120, y: 80 },
      teamPanel: "tasks",
      teamAsides: { a: { panel: "tasks", thread: 12, maximized: true }, b: {} },
      teamAsideSizes: { thread: 40 },
      teamComposerTray: true,
    });
    expect(readWorkspaceLayout(`other=value; ${cookie}`)).toEqual({
      sidebarWidth: 320,
      terminalSize: 42,
      sidebarCollapsed: true,
      terminalOpen: true,
      panels: { teams: true, sessions: false, apps: true, automations: false, connectors: false },
      hyperOpen: true,
      hyperPosition: { x: 120, y: 80 },
      teamPanel: "tasks",
      teamAsides: { a: { panel: "tasks", thread: 12, maximized: true }, b: {} },
      teamAsideSizes: { thread: 40 },
      teamComposerTray: true,
    });
  });

  test("validates stored layout and clamps dimensions", () => {
    expect(
      readWorkspaceLayout(
        cookieFor({
          sidebarWidth: 9999,
          terminalSize: 999,
          teamAsideSizes: { canvas: 99, thread: 5 },
        }),
      ),
    ).toMatchObject({
      sidebarWidth: 480,
      terminalSize: 80,
      teamAsideSizes: { canvas: 75, thread: 25 },
    });
    expect(readWorkspaceLayout("agent_teams_layout=%")).toEqual(defaultLayout);
  });
});

describe("remembered team asides", () => {
  test("keeps the same value when a Team's aside hasn't changed", () => {
    const asides = { a: { panel: "tasks", thread: 12, maximized: true as const } };

    expect(
      rememberTeamAside(asides, "a", {
        panel: "tasks",
        thread: 12,
        task: undefined,
        maximized: true,
      }),
    ).toBe(asides);
    expect(rememberTeamAside(asides, "a", { panel: "tasks", thread: 12 }).a).toEqual({
      panel: "tasks",
      thread: 12,
    });
  });

  test("moves a changed Team last and forgets the least recently changed beyond twenty", () => {
    const asides = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`team-${index}`, { panel: "overview" }]),
    );

    const changed = rememberTeamAside(asides, "team-0", { panel: "tasks" });
    expect(Object.keys(changed)).toEqual([
      ...Array.from({ length: 19 }, (_, index) => `team-${index + 1}`),
      "team-0",
    ]);

    const added = rememberTeamAside(changed, "team-new", { task: "t3" });
    expect(Object.keys(added)).toHaveLength(20);
    expect(added["team-1"]).toBeUndefined();
    expect(added["team-new"]).toEqual({ task: "t3" });
  });

  test("twenty remembered Teams fit within a browser's cookie limit", () => {
    const asides = Object.fromEntries(
      Array.from({ length: 20 }, () => [
        crypto.randomUUID(),
        { panel: "performance", thread: 123_456, maximized: true as const },
      ]),
    );
    const cookie = serializeWorkspaceLayout({
      ...defaultLayout,
      sidebarWidth: 320,
      panels: { teams: false, sessions: false, apps: true, automations: true, connectors: true },
      teamPanel: "performance",
      teamAsides: asides,
      teamAsideSizes: { overview: 40, canvas: 60, members: 70, thread: 45, tasks: 40 },
    });

    expect(cookie.length).toBeLessThan(4096);
    expect(readWorkspaceLayout(cookie).teamAsides).toEqual(asides);
  });
});

describe("sidebar panels", () => {
  const panels = { teams: true, sessions: true, apps: false, automations: true, connectors: false };

  test("open and close independently on desktop", () => {
    expect(setSidebarPanelExpanded(panels, "apps", true, false)).toEqual({ ...panels, apps: true });
    expect(setSidebarPanelExpanded(panels, "teams", false, false)).toEqual({
      ...panels,
      teams: false,
    });
  });

  test("a compact sidebar opens one panel at a time", () => {
    expect(setSidebarPanelExpanded(panels, "apps", true, true)).toEqual({
      teams: false,
      sessions: false,
      apps: true,
      automations: false,
      connectors: false,
    });
    expect(setSidebarPanelExpanded(panels, "teams", false, true)).toEqual({
      teams: false,
      sessions: false,
      apps: false,
      automations: false,
      connectors: false,
    });
  });

  test("a compact sidebar shows only the first expanded panel in sidebar order", () => {
    expect(compactSidebarPanels(panels)).toEqual({
      teams: true,
      sessions: false,
      apps: false,
      automations: false,
      connectors: false,
    });
    expect(compactSidebarPanels({ ...panels, teams: false })).toMatchObject({ sessions: true });
    expect(
      compactSidebarPanels({
        teams: false,
        sessions: false,
        apps: false,
        automations: false,
        connectors: false,
      }),
    ).toEqual({
      teams: false,
      sessions: false,
      apps: false,
      automations: false,
      connectors: false,
    });
  });
});
