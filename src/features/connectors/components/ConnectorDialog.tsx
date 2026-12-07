import { useId, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, Plus } from "lucide-react";
import { Button } from "@/shared/ui/button";
import { Checkbox } from "@/shared/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";
import { Input } from "@/shared/ui/input";
import { Textarea } from "@/shared/ui/textarea";
import { cn } from "@/shared/utils";
import {
  connectorHandle,
  connectorOptionsSchema,
  type Connector,
  type ConnectorOptions,
  type ConnectorTransport,
  type Machine,
} from "../model";
import { connectorMutations } from "../mutations";
import { connectorQueries } from "../queries";

const KINDS: { kind: ConnectorOptions["kind"]; label: string; placeholder: string }[] = [
  { kind: "service", label: "Service", placeholder: "BryanBot" },
  { kind: "agentPool", label: "Agent pool", placeholder: "Pool" },
  { kind: "asg", label: "ASG", placeholder: "ASG" },
  { kind: "airlock", label: "Airlock", placeholder: "Airlock" },
];

const TRANSPORTS: { type: ConnectorTransport["type"]; label: string }[] = [
  { type: "http", label: "URL" },
  { type: "devtunnel", label: "Dev tunnel" },
];

/** What the transport fields hold while they're edited. */
type TransportDraft = {
  type: ConnectorTransport["type"];
  url: string;
  tunnelId: string;
  port: string;
};

/** What a pool machine's fields hold while they're edited. */
type MachineDraft = {
  key: string;
  name: string;
  workspaces: string;
  scratchFolder: string;
  computeSlots: string;
  draining: boolean;
};

/** What an Airlock proxy's fields hold while they're edited. */
type AirlockDraft = { url: string; tokenFile: string; draining: boolean };

/** What an ASG's fields hold while they're edited. */
type AsgDraft = {
  subscriptionId: string;
  resourceGroup: string;
  groupName: string;
  region: string;
  repositories: string;
  allowedHosts: string;
  draining: boolean;
};

export function ConnectorDialog({
  connector,
  onOpenChange,
}: {
  connector?: Connector;
  onOpenChange: (open: boolean) => void;
}) {
  const saveMutation = useMutation(
    connector ? connectorMutations.update(connector.id) : connectorMutations.create(),
  );
  const [name, setName] = useState(connector?.name ?? "");
  const [kind, setKind] = useState<ConnectorOptions["kind"]>(connector?.kind ?? "service");
  // Each kind keeps its own draft, so switching kinds back and forth loses nothing.
  const [transport, setTransport] = useState(() =>
    transportDraft(connector?.kind === "service" ? connector.transport : undefined, {
      type: "http",
      port: "4243",
    }),
  );
  const [machines, setMachines] = useState<MachineDraft[]>(() =>
    connector?.kind === "agentPool" ? connector.nodes.map(machineDraft) : [machineDraft()],
  );
  const [airlock, setAirlock] = useState(() => airlockDraft(connector));
  const [asg, setAsg] = useState(() => asgDraft(connector));
  const options = connectorOptionsSchema.safeParse({ name, ...definition() });
  const handle = name.trim() ? ` as @${connectorHandle({ name })}` : "";

  function definition() {
    switch (kind) {
      case "service":
        return { kind, transport: transportFrom(transport) };
      case "agentPool":
        return { kind, nodes: machines.map(machineFrom) };
      case "airlock":
        return {
          kind,
          url: airlock.url.trim(),
          tokenFile: airlock.tokenFile,
          draining: airlock.draining,
        };
      case "asg":
        return {
          kind,
          group: {
            subscriptionId: asg.subscriptionId,
            resourceGroup: asg.resourceGroup,
            name: asg.groupName,
            region: asg.region,
          },
          repositories: lines(asg.repositories),
          allowedHosts: lines(asg.allowedHosts),
          draining: asg.draining,
        };
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options.success) return;
    saveMutation.mutate(options.data, { onSuccess: () => onOpenChange(false) });
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(kind !== "service" && "max-h-[90vh] overflow-y-auto sm:max-w-xl")}
      >
        <form className="space-y-4" onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{connector ? "Edit connector" : "Add connector"}</DialogTitle>
            <DialogDescription>{describe(kind, handle)}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Field label="Name">
              {(id) => (
                <Input
                  id={id}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={KINDS.find((each) => each.kind === kind)?.placeholder}
                />
              )}
            </Field>
            <Choice
              label="Kind"
              options={KINDS.map(({ kind: value, label }) => ({ value, label }))}
              value={kind}
              onChange={setKind}
            />
            {kind === "service" && <TransportFields value={transport} onChange={setTransport} />}
            {kind === "agentPool" && (
              <div className="space-y-3">
                {machines.map((machine, index) => (
                  <MachineFields
                    key={machine.key}
                    machine={machine}
                    onChange={(next) =>
                      setMachines(machines.map((each, at) => (at === index ? next : each)))
                    }
                    onRemove={
                      machines.length > 1
                        ? () => setMachines(machines.filter((_, at) => at !== index))
                        : undefined
                    }
                  />
                ))}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setMachines([...machines, machineDraft()])}
                >
                  <Plus className="mr-1 size-3.5" /> Add machine
                </Button>
              </div>
            )}
            {kind === "asg" && <AsgFields value={asg} onChange={setAsg} />}
            {kind === "airlock" && <AirlockFields value={airlock} onChange={setAirlock} />}
            {kind !== "service" && !options.success && (
              <p className="text-xs text-muted-foreground">{REQUIREMENTS[kind]}</p>
            )}
          </div>
          {saveMutation.error && (
            <p className="text-sm text-destructive">{saveMutation.error.message}</p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={saveMutation.isPending || !options.success}>
              {saveMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {connector ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What a connector of each kind does, under the dialog's title. */
function describe(kind: ConnectorOptions["kind"], handle: string): string {
  switch (kind) {
    case "service":
      return `Every team can talk to a connector by mentioning it${handle}. Agent Teams always dials the connector, so only the connector needs to be reachable.`;
    case "agentPool":
      return "Team agents run work in remote sessions on the pool's machines, through their VS Code agent hosts. Agent Teams reaches each machine with your gh sign-in and stores no secrets.";
    case "asg":
      return "Team agents run work in an Azure sandbox group's microVM, which holds no credentials: Copilot and git for its repositories get your gh sign-in from its network proxy, and it reaches nothing else but the hosts you allow. Agent Teams manages it with your az sign-in.";
    case "airlock":
      return "Team agents run work as quarantined Airlock tasks: they read public GitHub only, and every write they propose waits for your approval in Airlock.";
  }
}

const REQUIREMENTS: Record<Exclude<ConnectorOptions["kind"], "service">, string> = {
  agentPool:
    "Each machine needs its own name, a scratch folder, and workspaces written as owner/name = folder.",
  asg: "An ASG needs its subscription, resource group, sandbox group, a region such as westus, owner/name repositories, and plain host names.",
  airlock:
    "Airlock needs its agent host's ws:// address without the token, and the file Airlock keeps the token in.",
};

/** One machine of a pool: its VS Code tunnel, which reaches its agent host, and where sessions start. */
function MachineFields({
  machine,
  onChange,
  onRemove,
}: {
  machine: MachineDraft;
  onChange: (machine: MachineDraft) => void;
  onRemove?: () => void;
}) {
  return (
    <fieldset className="space-y-3 rounded-md border border-border/70 p-3">
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Field label="Machine">
            {(id) => (
              <Input
                id={id}
                value={machine.name}
                onChange={(event) => onChange({ ...machine, name: event.target.value })}
                placeholder="brchen-db3"
              />
            )}
          </Field>
        </div>
        {onRemove && (
          <Button type="button" size="sm" variant="ghost" onClick={onRemove}>
            Remove
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        The name of the machine&apos;s VS Code tunnel.
      </p>
      <Field label="Workspaces">
        {(id) => (
          <Textarea
            id={id}
            rows={2}
            value={machine.workspaces}
            onChange={(event) => onChange({ ...machine, workspaces: event.target.value })}
            placeholder="bryanchen-d/vscode-space = C:\Users\you\repos\vscode-space"
          />
        )}
      </Field>
      <p className="text-xs text-muted-foreground">
        One repository per line, as owner/name = its folder on the machine. Sessions for a team
        working in one of them start there; others start in the scratch folder.
      </p>
      <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-2">
        <Field label="Scratch folder">
          {(id) => (
            <Input
              id={id}
              value={machine.scratchFolder}
              onChange={(event) => onChange({ ...machine, scratchFolder: event.target.value })}
              placeholder="C:\Users\you\.agent-node\scratch"
            />
          )}
        </Field>
        <Field label="Compute slots">
          {(id) => (
            <Input
              id={id}
              inputMode="numeric"
              value={machine.computeSlots}
              onChange={(event) => onChange({ ...machine, computeSlots: event.target.value })}
            />
          )}
        </Field>
      </div>
      <DrainingField
        checked={machine.draining}
        onChange={(draining) => onChange({ ...machine, draining })}
      />
    </fieldset>
  );
}

/**
 * Where an ASG's microVM runs, in a group whose SandboxGroup Data Owner role your az sign-in
 * holds, and what its network reaches besides Copilot.
 */
function AsgFields({ value, onChange }: { value: AsgDraft; onChange: (value: AsgDraft) => void }) {
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Subscription">
          {(id) => (
            <Input
              id={id}
              value={value.subscriptionId}
              onChange={(event) => onChange({ ...value, subscriptionId: event.target.value })}
              placeholder="00000000-0000-0000-0000-000000000000"
            />
          )}
        </Field>
        <Field label="Resource group">
          {(id) => (
            <Input
              id={id}
              value={value.resourceGroup}
              onChange={(event) => onChange({ ...value, resourceGroup: event.target.value })}
              placeholder="rg-sandboxes"
            />
          )}
        </Field>
        <Field label="Sandbox group">
          {(id) => (
            <Input
              id={id}
              value={value.groupName}
              onChange={(event) => onChange({ ...value, groupName: event.target.value })}
              placeholder="my-sandboxes"
            />
          )}
        </Field>
        <Field label="Region">
          {(id) => (
            <Input
              id={id}
              value={value.region}
              onChange={(event) => onChange({ ...value, region: event.target.value })}
              placeholder="westus"
            />
          )}
        </Field>
      </div>
      <Field label="Repositories">
        {(id) => (
          <Textarea
            id={id}
            rows={2}
            value={value.repositories}
            onChange={(event) => onChange({ ...value, repositories: event.target.value })}
            placeholder="bryanchen-d/toy-box"
          />
        )}
      </Field>
      <Field label="Allowed hosts">
        {(id) => (
          <Textarea
            id={id}
            rows={2}
            value={value.allowedHosts}
            onChange={(event) => onChange({ ...value, allowedHosts: event.target.value })}
            placeholder="registry.npmjs.org"
          />
        )}
      </Field>
      <p className="text-xs text-muted-foreground">
        One per line: repositories as owner/name, which it may clone and push to, and hosts such as
        package registries.
      </p>
      <DrainingField
        checked={value.draining}
        onChange={(draining) => onChange({ ...value, draining })}
      />
    </>
  );
}

/** An Airlock proxy's agent host on this machine, and the file Airlock keeps its token in. */
function AirlockFields({
  value,
  onChange,
}: {
  value: AirlockDraft;
  onChange: (value: AirlockDraft) => void;
}) {
  return (
    <>
      <Field label="Agent host">
        {(id) => (
          <Input
            id={id}
            value={value.url}
            onChange={(event) => onChange({ ...value, url: event.target.value })}
            placeholder="ws://127.0.0.1:8445"
          />
        )}
      </Field>
      <Field label="Token file">
        {(id) => (
          <Input
            id={id}
            value={value.tokenFile}
            onChange={(event) => onChange({ ...value, tokenFile: event.target.value })}
            placeholder="\\wsl.localhost\Ubuntu\home\you\.airlock\agent-host-token"
          />
        )}
      </Field>
      <p className="text-xs text-muted-foreground">
        <code>npm run proxy -- agent-host</code> prints the address; leave its token out, since
        Agent Teams reads it from Airlock&apos;s file when it connects.
      </p>
      <DrainingField
        checked={value.draining}
        onChange={(draining) => onChange({ ...value, draining })}
      />
    </>
  );
}

function DrainingField({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={onChange} />
      <label htmlFor={id} className="text-sm">
        Draining: finish its sessions, but take no new ones
      </label>
    </div>
  );
}

function TransportFields({
  value,
  onChange,
}: {
  value: TransportDraft;
  onChange: (value: TransportDraft) => void;
}) {
  return (
    <>
      <Choice
        label="Connect with"
        options={TRANSPORTS.map(({ type, label }) => ({ value: type, label }))}
        value={value.type}
        onChange={(type) => onChange({ ...value, type })}
      />
      {value.type === "http" ? (
        <Field label="URL">
          {(id) => (
            <Input
              id={id}
              value={value.url}
              onChange={(event) => onChange({ ...value, url: event.target.value })}
              placeholder="http://127.0.0.1:4243"
            />
          )}
        </Field>
      ) : (
        <DevTunnelFields
          tunnelId={value.tunnelId}
          port={value.port}
          onChange={(next) => onChange({ ...value, ...next })}
        />
      )}
    </>
  );
}

function Choice<Value extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: Value; label: string }[];
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">{label}</p>
      <div className="inline-flex rounded-md border border-border/70 p-0.5" role="radiogroup">
        {options.map((option) => (
          <Button
            key={option.value}
            type="button"
            size="sm"
            variant={value === option.value ? "secondary" : "ghost"}
            role="radio"
            aria-checked={value === option.value}
            className="h-7 px-3"
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

function transportDraft(
  transport: ConnectorTransport | undefined,
  defaults: { type: ConnectorTransport["type"]; port: string },
): TransportDraft {
  return {
    type: transport?.type ?? defaults.type,
    url: transport?.type === "http" ? transport.url : `http://127.0.0.1:${defaults.port}`,
    tunnelId: transport?.type === "devtunnel" ? transport.tunnelId : "",
    port: transport?.type === "devtunnel" ? String(transport.port) : defaults.port,
  };
}

function transportFrom(draft: TransportDraft) {
  return draft.type === "http"
    ? { type: draft.type, url: draft.url.trim() }
    : { type: draft.type, tunnelId: draft.tunnelId, port: Number(draft.port) };
}

/** A machine's fields, defaulting to no compute limit. */
function machineDraft(machine?: Machine): MachineDraft {
  return {
    key: crypto.randomUUID(),
    name: machine?.name ?? "",
    workspaces: (machine?.workspaces ?? [])
      .map(({ repository, folder }) => `${repository} = ${folder}`)
      .join("\n"),
    scratchFolder: machine?.scratchFolder ?? "",
    computeSlots: String(machine?.computeSlots ?? 9_999),
    draining: machine?.draining ?? false,
  };
}

function machineFrom(draft: MachineDraft) {
  return {
    name: draft.name,
    workspaces: lines(draft.workspaces).map((line) => {
      const [repository = "", ...folder] = line.split("=");
      return { repository: repository.trim(), folder: folder.join("=").trim() };
    }),
    scratchFolder: draft.scratchFolder,
    computeSlots: Number(draft.computeSlots),
    draining: draft.draining,
  };
}

function airlockDraft(connector?: Connector): AirlockDraft {
  return connector?.kind === "airlock"
    ? { url: connector.url, tokenFile: connector.tokenFile, draining: connector.draining }
    : { url: "ws://127.0.0.1:8445", tokenFile: "", draining: false };
}

function asgDraft(connector?: Connector): AsgDraft {
  return connector?.kind === "asg"
    ? {
        subscriptionId: connector.group.subscriptionId,
        resourceGroup: connector.group.resourceGroup,
        groupName: connector.group.name,
        region: connector.group.region,
        repositories: connector.repositories.join("\n"),
        allowedHosts: connector.allowedHosts.join("\n"),
        draining: connector.draining,
      }
    : {
        subscriptionId: "",
        resourceGroup: "",
        groupName: "",
        region: "",
        repositories: "",
        allowedHosts: "registry.npmjs.org\nnodejs.org",
        draining: false,
      };
}

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}
/** Offers the logged-in account's tunnels, and still accepts any tunnel by hand. */
function DevTunnelFields({
  tunnelId,
  port,
  onChange,
}: {
  tunnelId: string;
  port: string;
  onChange: (value: { tunnelId: string; port: string }) => void;
}) {
  const tunnels = useQuery(connectorQueries.tunnels());

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <p className="text-sm font-medium">Your dev tunnels</p>
        {tunnels.isPending ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> Looking for your dev tunnels...
          </p>
        ) : tunnels.error ? (
          <p className="text-xs text-muted-foreground">
            Couldn't list your dev tunnels: {tunnels.error.message} Enter the tunnel below.
          </p>
        ) : tunnels.data.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Your devtunnel account has no tunnels yet. Create one where the connector runs, or enter
            it below.
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {tunnels.data.flatMap((tunnel) =>
              (tunnel.ports.length ? tunnel.ports : [Number(port) || 4243]).map((tunnelPort) => {
                const selected = tunnel.tunnelId === tunnelId && String(tunnelPort) === port;
                return (
                  <Button
                    key={`${tunnel.tunnelId}:${tunnelPort}`}
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-pressed={selected}
                    title={tunnel.hosted ? "Hosted now" : "Not hosted right now"}
                    className={cn("h-7 gap-1.5 font-mono text-xs", selected && "ring-2 ring-ring")}
                    onClick={() =>
                      onChange({ tunnelId: tunnel.tunnelId, port: String(tunnelPort) })
                    }
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        tunnel.hosted ? "bg-green-500" : "bg-muted-foreground/40",
                      )}
                    />
                    {tunnel.tunnelId}:{tunnelPort}
                  </Button>
                );
              }),
            )}
          </div>
        )}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
        <Field label="Tunnel ID">
          {(id) => (
            <Input
              id={id}
              value={tunnelId}
              onChange={(event) => onChange({ tunnelId: event.target.value, port })}
              placeholder="bryanbot.usw2"
            />
          )}
        </Field>
        <Field label="Port">
          {(id) => (
            <Input
              id={id}
              inputMode="numeric"
              value={port}
              onChange={(event) => onChange({ tunnelId, port: event.target.value })}
            />
          )}
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        Agent Teams reaches the tunnel with tokens from your devtunnel login, so this machine needs
        the devtunnel CLI signed in to the account that owns the tunnel. A Microsoft account renews
        itself; a GitHub account needs signing in again every few days.
      </p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label className="text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      {children(id)}
    </div>
  );
}
