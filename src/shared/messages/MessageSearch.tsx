import { useRef, useState, type ReactNode, type RefObject } from "react";
import { formatForDisplay, useHotkey } from "@tanstack/react-hotkeys";
import { useQuery, type QueryKey, type UseQueryOptions } from "@tanstack/react-query";
import { useDebouncedValue } from "@tanstack/react-pacer/debouncer";
import { Search } from "lucide-react";
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompleteStatus,
} from "@/shared/ui/autocomplete";
import { cn } from "@/shared/utils";
import {
  MESSAGE_SEARCH_LIMIT,
  MESSAGE_SEARCH_QUERY_LIMIT,
  type MessageSearchMatch,
} from "./search";

type MessageSearchProps<TMatch extends MessageSearchMatch, TKey extends QueryKey> = {
  queries: (query: string) => UseQueryOptions<TMatch[], Error, TMatch[], TKey>;
  getKey: (match: TMatch) => string | number;
  getLabel: (match: TMatch) => string;
  isVisible: boolean;
  hotkeyTarget: RefObject<HTMLElement | null>;
  onSelect: (match: TMatch) => void;
  placeholder?: string;
  /** Controls that follow the search field in its row. */
  actions?: ReactNode;
  className?: string;
};

/**
 * A search field whose newest matching messages drop down beneath it as the user types. Opening a
 * match keeps the query, so clicking the field shows its matches again; Escape closes them, then
 * clears the query.
 */
export function MessageSearch<TMatch extends MessageSearchMatch, TKey extends QueryKey>({
  queries,
  getKey,
  getLabel,
  isVisible,
  hotkeyTarget,
  onSelect,
  placeholder = "Search this chat...",
  actions,
  className,
}: MessageSearchProps<TMatch, TKey>) {
  const inputRef = useRef<HTMLInputElement>(null);
  useHotkey(
    "Mod+F",
    () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    },
    { target: hotkeyTarget, enabled: isVisible, ignoreInputs: false },
  );
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const text = query.trim();
  const showing = open && isVisible && text !== "";
  const [debouncedText] = useDebouncedValue(text, { wait: 200 });
  const { data, error, isPending, isFetching } = useQuery({
    ...queries(debouncedText),
    enabled: showing,
    refetchInterval: showing ? 1000 : false,
  });
  const waiting = text !== debouncedText || isPending;
  const matches = waiting || error ? [] : (data ?? []);
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-end gap-1 border-b bg-panel px-3 py-1",
        className,
      )}
    >
      <Autocomplete
        items={matches}
        filter={null}
        value={query}
        // Opening a match would otherwise replace the query with that match's key.
        onValueChange={(value, details) => {
          if (details.reason !== "item-press") setQuery(value);
        }}
        open={showing}
        onOpenChange={setOpen}
        openOnInputClick
        autoHighlight
        itemToStringValue={(match) => String(getKey(match))}
      >
        <div className="relative w-64 min-w-32 shrink">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <AutocompleteInput
            ref={inputRef}
            aria-label="Search messages"
            title={`Search messages (${formatForDisplay("Mod+F")})`}
            aria-keyshortcuts="Control+f Meta+f"
            placeholder={placeholder}
            maxLength={MESSAGE_SEARCH_QUERY_LIMIT}
            className="h-8 ps-8"
            // Escape on a search with text belongs to the search, not the pane around it.
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) event.preventDefault();
            }}
          />
        </div>
        <AutocompleteContent
          align="end"
          className="w-96"
          aria-busy={waiting || isFetching || undefined}
        >
          <AutocompleteStatus className={cn(error && !waiting && "text-sm text-destructive")}>
            {waiting
              ? "Searching..."
              : error
                ? `Unable to search messages: ${error.message}`
                : matches.length
                  ? `Newest matches (up to ${MESSAGE_SEARCH_LIMIT})`
                  : "No matching messages."}
          </AutocompleteStatus>
          <AutocompleteList>
            {(match: TMatch) => (
              <AutocompleteItem
                key={getKey(match)}
                value={match}
                // A lighter highlight keeps each snippet's marked match visible.
                className="flex-col items-start gap-1 data-highlighted:bg-accent/50"
                onClick={() => onSelect(match)}
              >
                <span className="text-xs capitalize text-muted-foreground">{getLabel(match)}</span>
                <span className="line-clamp-3 break-words whitespace-pre-wrap">
                  {match.before}
                  <mark className="rounded bg-accent text-accent-foreground">{match.match}</mark>
                  {match.after}
                </span>
              </AutocompleteItem>
            )}
          </AutocompleteList>
        </AutocompleteContent>
      </Autocomplete>
      {actions}
    </div>
  );
}
