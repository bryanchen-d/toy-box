import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/**
 * A Team panel's title row. Panels open beside the 2.5rem panel bar, so the row's end clears the
 * pane's floating actions only by what they reach past the bar, as the chat header does.
 */
export function TeamPanelHeader({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon | ReactElement;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex min-h-12 shrink-0 items-center gap-2 border-b bg-background px-3 pr-[max(0.75rem,calc(var(--agent-teams-pane-actions-inset,0px)-2.5rem))]">
      {isValidElement(Icon) ? (
        Icon
      ) : (
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <h2 className="min-w-0 truncate text-sm font-medium">{title}</h2>
      {children}
    </header>
  );
}
