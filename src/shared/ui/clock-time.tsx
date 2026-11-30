const clockFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateClockFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const fullFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });

/**
 * A time of day with its full date on hover, for timelines already divided by day. `withDate`
 * names the day too, such as "Dec 2, 9:00 AM", for a time that stands alone.
 */
export function ClockTime({
  date,
  withDate = false,
  className,
}: {
  date: Date | string;
  withDate?: boolean;
  className?: string;
}) {
  const value = typeof date === "string" ? new Date(date) : date;

  return (
    <time
      className={className}
      dateTime={value.toISOString()}
      title={fullFormatter.format(value)}
      suppressHydrationWarning
    >
      {(withDate ? dateClockFormatter : clockFormatter).format(value)}
    </time>
  );
}
