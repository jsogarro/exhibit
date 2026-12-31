export function MetaField({ label, value, target, open }: { label: string; value: string; target: string; open: (target: string) => void }) {
  return <div className="grid grid-cols-[minmax(5rem,1fr)_2fr] items-baseline gap-2 border-b border-hairline py-1 text-sm">
    <dt className="text-muted">{label}</dt><dd className="m-0 min-w-0"><a href="?v=page" aria-label={label + ": " + value}
      className="inline-flex min-h-8 min-w-8 items-center break-words text-accent-ink tabular-nums hover:underline"
      onClick={event => { event.preventDefault(); open(target) }}>{value}</a></dd></div>
}
