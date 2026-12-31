import type { Figures } from "../lightbox/api"
import { figureRows } from "../lightbox/FigureRows"

export function DataTable({ data, open }: { data?: Figures; open: (target: string) => void }) {
  return <div className="overflow-auto"><table aria-label="Chart observations" className="w-full text-left text-sm tabular-nums">
    <thead><tr>{["Observation", "Value", "Status", "Source"].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{figureRows(data).map(row => <tr key={row.target}><th scope="row">{row.label}</th><td>{row.value}</td><td>{row.status}</td>
      <td><a href="?v=page" className="inline-flex min-h-11 items-center text-accent-ink underline" onClick={event => { event.preventDefault(); open(row.target) }}>Open on page</a></td></tr>)}</tbody>
  </table></div>
}
