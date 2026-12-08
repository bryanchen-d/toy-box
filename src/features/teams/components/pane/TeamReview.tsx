import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, ClipboardCheck } from "lucide-react";
import type { TeamAgent } from "@teams/model";
import { sessionQueries } from "@sessions/queries";
import { SubSessionOutputCard } from "@workers/components/SubSessionOutputCard";
import { workerQueries } from "@workers/queries";
import { useWorkspaceSurface } from "@workspace/hooks/layout/surface";
import { Button } from "@/shared/ui/button";
import { cn } from "@/shared/utils";
import { TeamPanelHeader } from "./TeamPanelHeader";

/**
 * What this team's sandbox sub sessions handed back, which no agent reads until the user hands it
 * over: pending outputs first, then the week's decided ones, folded away.
 */
export function TeamReview({ teamId, agents }: { teamId: string; agents: readonly TeamAgent[] }) {
  const { data: outputs = [] } = useQuery(workerQueries.outputs(teamId));
  const { data: sessionIds } = useQuery({
    ...sessionQueries.state(),
    select: (state) => new Set(state.sessions.map(({ id }) => id)),
  });
  const { openSession } = useWorkspaceSurface();
  const [showDecided, setShowDecided] = useState(false);
  const pending = outputs.filter(({ status }) => status === "pending");
  const decided = outputs.filter(({ status }) => status !== "pending");
  const card = (output: (typeof outputs)[number]) => (
    <SubSessionOutputCard
      key={output.id}
      output={output}
      agents={agents}
      onSessionOpen={
        openSession && sessionIds?.has(output.sessionId)
          ? () => openSession(output.sessionId)
          : undefined
      }
    />
  );

  return (
    <section aria-label="Review" className="flex h-full min-h-0 min-w-0 flex-col bg-panel">
      <TeamPanelHeader icon={ClipboardCheck} title="Review" />
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {pending.length > 0 ? (
          <div role="list" aria-label="Waiting for review" className="space-y-3">
            {pending.map(card)}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground italic">
            Nothing waits for review. What sandbox sub sessions hand back waits here, and no agent
            reads it until you hand it over.
          </p>
        )}
        {decided.length > 0 && (
          <div className="space-y-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="-ml-2 text-muted-foreground"
              aria-expanded={showDecided}
              onClick={() => setShowDecided((shown) => !shown)}
            >
              <ChevronRight
                aria-hidden
                className={cn("transition-transform", showDecided && "rotate-90")}
              />
              Decided this week
            </Button>
            {showDecided && (
              <div role="list" aria-label="Decided outputs" className="space-y-3">
                {decided.map(card)}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
