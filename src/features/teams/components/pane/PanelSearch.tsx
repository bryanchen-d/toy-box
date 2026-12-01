import { Search, X } from "lucide-react";
import { Input } from "@/shared/ui/input";
import { cn } from "@/shared/utils";

/**
 * A panel's search field, filtering as the user types. Escape or the clear button empties it, and
 * Escape on a search with text clears it rather than closing the panel.
 */
export function PanelSearch({
  value,
  onChange,
  label,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  className?: string;
}) {
  return (
    <div className={cn("relative", className)}>
      <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !value) return;
          event.preventDefault();
          onChange("");
        }}
        placeholder={label}
        aria-label={label}
        className="h-8 ps-8 pe-8"
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          className="absolute end-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          onClick={() => onChange("")}
        >
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}
