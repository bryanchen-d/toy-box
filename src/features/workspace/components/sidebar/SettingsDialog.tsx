import { Checkbox } from "@/shared/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/shared/ui/dialog";
import { Input } from "@/shared/ui/input";
import { Separator } from "@/shared/ui/separator";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/shared/ui/select";
import { isAccentColor, isSessionFeatureScope } from "@workspace/model/config/settings";
import { isTypingEffect } from "@/shared/composers/typing-effect/painter";
import { useUpdateWorkspaceSetting, useWorkspaceSelector } from "@workspace/hooks/state";
import { ProviderSettings } from "@providers/components/ProviderSettings";
import { useThemePreference } from "@/shared/hooks/useColorScheme";
import { isThemePreference, setThemePreference } from "@/shared/theme";

const THEME_OPTIONS = { system: "System", light: "Light", dark: "Dark" } as const;

const TYPING_EFFECT_OPTIONS = {
  ink: "Ink",
  sparks: "Sparks",
  neon: "Neon",
  comet: "Comet",
  off: "Off",
} as const;

const AUTO_FOCUS_ARTIFACT_OPTIONS = {
  always: "Always",
  sessions: "Sessions",
  automations: "Automations",
  never: "Never",
} as const;

export function SettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const settings = useWorkspaceSelector((workspace) => workspace.settings);
  const updateSetting = useUpdateWorkspaceSetting();
  const { accentColor, terminalShell, useWorktree, autoFocusArtifacts, typingEffect } = settings;
  const themePreference = useThemePreference();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="show-sessions-and-automations"
                checked={settings.showSessionsAndAutomations}
                onCheckedChange={(checked) => {
                  updateSetting("showSessionsAndAutomations", checked);
                }}
              />
              <label
                htmlFor="show-sessions-and-automations"
                className="text-sm font-medium text-foreground"
              >
                Show sessions and automations
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              Shared across devices. When off, hides standalone sessions and automations and pauses
              scheduled automations. Active runs finish; team routines are unaffected. Turning it on
              resumes scheduling.
            </p>
          </div>
          <div className="grid gap-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="show-apps"
                checked={settings.showApps}
                onCheckedChange={(checked) => {
                  updateSetting("showApps", checked);
                }}
              />
              <label htmlFor="show-apps" className="text-sm font-medium text-foreground">
                Show apps
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              Shared across devices. Shows the Apps section in the sidebar. Hiding it does not close
              open apps.
            </p>
          </div>
          <div className="grid gap-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id="show-sidebar-tools"
                checked={settings.showSidebarTools}
                onCheckedChange={(checked) => {
                  updateSetting("showSidebarTools", checked);
                }}
              />
              <label htmlFor="show-sidebar-tools" className="text-sm font-medium text-foreground">
                Show sidebar tools
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              Shared across devices. Shows Hyper session, Files and Screens, and Terminal buttons.
              Hiding them does not close anything already open.
            </p>
          </div>
          <div className="grid gap-2">
            <label htmlFor="theme-preference" className="text-sm font-medium text-foreground">
              Appearance
            </label>
            <Select
              items={THEME_OPTIONS}
              value={themePreference}
              onValueChange={(value) => {
                if (isThemePreference(value)) setThemePreference(value);
              }}
            >
              <SelectTrigger id="theme-preference" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(THEME_OPTIONS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Saved in this browser. System follows your device's light or dark appearance.
            </p>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-x-4 gap-y-2">
            <label htmlFor="auto-focus-artifacts" className="text-sm font-medium text-foreground">
              Auto-focus artifacts
            </label>
            <label htmlFor="accent-color" className="text-sm font-medium text-foreground">
              Accent color
            </label>
            <Select
              items={AUTO_FOCUS_ARTIFACT_OPTIONS}
              value={autoFocusArtifacts}
              onValueChange={(value) => {
                if (isSessionFeatureScope(value)) {
                  updateSetting("autoFocusArtifacts", value);
                }
              }}
            >
              <SelectTrigger id="auto-focus-artifacts" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(AUTO_FOCUS_ARTIFACT_OPTIONS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative flex h-9 items-center gap-2 rounded-md border border-input bg-transparent px-3 shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50">
              <span
                aria-hidden="true"
                className="size-4 shrink-0 rounded-full border border-black/10 bg-accent"
              />
              <code className="text-xs text-muted-foreground uppercase">{accentColor}</code>
              <input
                id="accent-color"
                type="color"
                value={accentColor}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (isAccentColor(value)) updateSetting("accentColor", value);
                }}
                className="absolute inset-0 size-full cursor-pointer opacity-0"
              />
            </div>
          </div>
          <div className="grid gap-2">
            <label htmlFor="typing-effect" className="text-sm font-medium text-foreground">
              Typing effect
            </label>
            <Select
              items={TYPING_EFFECT_OPTIONS}
              value={typingEffect}
              onValueChange={(value) => {
                if (isTypingEffect(value)) updateSetting("typingEffect", value);
              }}
            >
              <SelectTrigger id="typing-effect" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(TYPING_EFFECT_OPTIONS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Shared across devices. What the message box draws as you type, in your accent color.
              Off when your device asks for reduced motion.
            </p>
          </div>
          <div className="grid gap-2">
            <label htmlFor="terminal-shell" className="text-sm font-medium text-foreground">
              Terminal shell
            </label>
            <Input
              key={terminalShell}
              id="terminal-shell"
              defaultValue={terminalShell}
              onBlur={(event) => {
                const value = event.currentTarget.value.trim();
                event.currentTarget.value = value;
                updateSetting("terminalShell", value);
              }}
              placeholder="/bin/zsh or zsh"
              spellCheck={false}
            />
            <p className="text-xs text-muted-foreground">
              Provide a full path or a binary on your PATH. Close and reopen the terminal to apply.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="use-worktree"
              checked={useWorktree}
              onCheckedChange={(checked) => {
                updateSetting("useWorktree", checked);
              }}
            />
            <label htmlFor="use-worktree" className="text-sm font-medium text-foreground">
              Start new sessions in a worktree
            </label>
          </div>
          <Separator />
          <ProviderSettings />
        </div>
      </DialogContent>
    </Dialog>
  );
}
