import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronRight, ClipboardCheck, Loader2 } from "lucide-react";
import { Badge } from "@/shared/ui/badge";
import { Button } from "@/shared/ui/button";
import { RelativeTime } from "@/shared/ui/relative-time";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/shared/ui/select";
import { cn } from "@/shared/utils";
import type { OutputValue, SubSessionOutput } from "../model/outputs";
import { workerMutations } from "../mutations";

/**
 * One output a sandbox sub session submitted, as the user reviews it: its values as plain text,
 * never rendered as Markdown or links, and the writes it made, with the agent to hand it to. A
 * decided output folds away under its decision.
 */
export function SubSessionOutputCard({
  output,
  agents,
  onSessionOpen,
}: {
  output: SubSessionOutput;
  /** The team's agents, which it can be handed to. */
  agents: readonly { id: string; name: string }[];
  onSessionOpen?: () => void;
}) {
  const decide = useMutation(workerMutations.decideOutput);
  const [agentId, setAgentId] = useState(output.deliverTo);
  const nameOf = (id: string) => agents.find((agent) => agent.id === id)?.name ?? "a former agent";
  const pending = output.status === "pending";
  const title = `Output ${output.id} · ${output.name ?? "Sandbox sub session"}`;

  const header = (
    <header className="flex items-start gap-2">
      <ClipboardCheck
        aria-hidden
        className={cn("mt-0.5 size-4 shrink-0", pending ? "text-primary" : "text-muted-foreground")}
      />
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="font-medium [overflow-wrap:anywhere]">{title}</h3>
        <p className="text-xs text-muted-foreground">
          Dispatched by {nameOf(output.ownerSessionId)} · <RelativeTime date={output.createdAt} />
        </p>
        {!pending && (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Badge variant="metadata">
              {output.handedTo ? `Handed to ${nameOf(output.handedTo)}` : "Rejected"}
            </Badge>
            {output.decidedAt && <RelativeTime date={output.decidedAt} />}
          </p>
        )}
      </div>
      {!pending && (
        <ChevronRight
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
      )}
    </header>
  );

  const details = (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2">
        {Object.entries(output.fields).map(([field, spec]) => (
          <div key={field} className="contents">
            <dt title={spec.description} className="font-mono text-xs text-muted-foreground">
              {field}
            </dt>
            <dd className="min-w-0">
              {spec.type === "patch" && typeof output.values[field] === "string" ? (
                <PatchView patch={output.values[field]} />
              ) : (
                <OutputValueView value={output.values[field]} />
              )}
            </dd>
          </div>
        ))}
      </dl>
      {output.externalWrites.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {output.externalWrites.length} external{" "}
            {output.externalWrites.length === 1 ? "write" : "writes"} it made, such as pushes
          </summary>
          <ul className="mt-2 space-y-1 font-mono text-xs [overflow-wrap:anywhere]">
            {output.externalWrites.map((write, index) => (
              // eslint-disable-next-line react/no-array-index-key -- writes are only appended, so a position is a write
              <li key={index}>{write}</li>
            ))}
          </ul>
        </details>
      )}
      {decide.error && (
        <p role="alert" className="text-xs text-destructive">
          {decide.error.message}
        </p>
      )}
      <footer className="flex flex-wrap items-center justify-between gap-2">
        {onSessionOpen ? (
          <Button type="button" size="sm" variant="ghost" onClick={onSessionOpen}>
            Open session
          </Button>
        ) : (
          <span />
        )}
        {pending && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={decide.isPending}
              onClick={() => decide.mutate({ outputId: output.id, decision: "reject" })}
            >
              Reject
            </Button>
            <Select
              items={agents.map(({ id, name }) => ({ value: id, label: name }))}
              value={agentId}
              onValueChange={(next: string) => setAgentId(next)}
            >
              <SelectTrigger size="sm" aria-label="Agent to hand it to" className="max-w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {agents.map(({ id, name }) => (
                  <SelectItem key={id} value={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              size="sm"
              disabled={decide.isPending || !agents.some(({ id }) => id === agentId)}
              onClick={() => decide.mutate({ outputId: output.id, decision: "hand_over", agentId })}
            >
              {decide.isPending && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              Hand over
            </Button>
          </div>
        )}
      </footer>
    </>
  );

  return (
    <article
      role="listitem"
      aria-label={`${pending ? "Pending" : "Decided"} output: ${title}`}
      className="rounded-lg border bg-background p-3 text-sm"
    >
      {pending ? (
        <div className="space-y-3">
          {header}
          {details}
        </div>
      ) : (
        <details className="group">
          <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
            {header}
          </summary>
          <div className="mt-3 space-y-3">{details}</div>
        </details>
      )}
    </article>
  );
}

/** A diff to review before an agent applies it: its size, then its lines, colored by kind. */
function PatchView({ patch }: { patch: string }) {
  const lines = patch.split("\n");
  const files = lines.filter((line) => line.startsWith("diff --git ")).length || 1;
  const added = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const removed = lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  return (
    <details>
      <summary className="cursor-pointer text-xs text-muted-foreground">
        {files} {files === 1 ? "file" : "files"},{" "}
        <span className="text-green-700 dark:text-green-400">+{added}</span>{" "}
        <span className="text-red-700 dark:text-red-400">−{removed}</span>
      </summary>
      <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
        {lines.map((line, index) => (
          // eslint-disable-next-line react/no-array-index-key -- a submitted patch never changes
          <div key={index} className={cn("whitespace-pre", diffLineClass(line))}>
            {line || " "}
          </div>
        ))}
      </pre>
    </details>
  );
}

function diffLineClass(line: string): string | undefined {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git "))
    return "font-semibold";
  if (line.startsWith("@@")) return "text-muted-foreground";
  if (line.startsWith("+")) return "bg-green-500/10 text-green-800 dark:text-green-300";
  if (line.startsWith("-")) return "bg-red-500/10 text-red-800 dark:text-red-300";
  return undefined;
}

/** A value as plain text, so nothing the sandbox wrote renders as a link or markup. */
function OutputValueView({ value }: { value: OutputValue | undefined }) {
  if (value === undefined) return <span className="text-muted-foreground">—</span>;
  if (typeof value === "boolean") return <span>{value ? "Yes" : "No"}</span>;
  if (Array.isArray(value)) {
    return value.length ? (
      <ul className="list-disc space-y-0.5 pl-4 [overflow-wrap:anywhere]">
        {value.map((item, index) => (
          // eslint-disable-next-line react/no-array-index-key -- a submitted list never changes
          <li key={index} className="whitespace-pre-wrap">
            {item}
          </li>
        ))}
      </ul>
    ) : (
      <span className="text-muted-foreground">None</span>
    );
  }
  return <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{String(value)}</p>;
}
