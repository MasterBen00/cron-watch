import type { CheckStatus } from '../../shared/types'

const COLORS: Record<CheckStatus, string> = {
  up: '#4c1',
  late: '#dfb317',
  down: '#e05d44',
  new: '#9f9f9f',
  paused: '#9f9f9f',
}

/** Rough Verdana 11px advance widths, good enough for shields-style badges. */
function textWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    if ('ijl.,:;!|\'`'.includes(ch)) w += 3.2
    else if ('frt()[]{} '.includes(ch)) w += 4.4
    else if ('mwMW@%'.includes(ch)) w += 10
    else if (ch >= 'A' && ch <= 'Z') w += 7.6
    else w += 6.6
  }
  return Math.round(w)
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Shields.io "flat" style badge: `label | status`. */
export function renderBadge(label: string, status: CheckStatus): string {
  const l = esc(label)
  const r = esc(status)
  const lw = textWidth(label) + 10
  const rw = textWidth(status) + 10
  const w = lw + rw
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${l}: ${r}">
<title>${l}: ${r}</title>
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${rw}" height="20" fill="${COLORS[status]}"/><rect width="${w}" height="20" fill="url(#s)"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${lw / 2}" y="15" fill="#010101" fill-opacity=".3">${l}</text><text x="${lw / 2}" y="14">${l}</text>
<text x="${lw + rw / 2}" y="15" fill="#010101" fill-opacity=".3">${r}</text><text x="${lw + rw / 2}" y="14">${r}</text>
</g></svg>`
}
