export interface ParsedCalendarEvent {
  title: string
  start: Date
  end: Date
  allDay: boolean
  location: string
}

export interface CalendarTileEvent {
  title: string
  time: string
  location: string
  startsIn: string
  live: boolean
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .replace(/\s+/g, ' ')
    .trim()
}

function unfoldIcsLines(icsText: string): string[] {
  const normalized = icsText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rawLines = normalized.split('\n')
  const lines: string[] = []
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1)
    }
    else {
      lines.push(line)
    }
  }
  return lines
}

function parseIcsDate(rawValue: string, params: string): { date: Date; allDay: boolean } | null {
  const val = rawValue.trim()
  const isDateOnly = /VALUE=DATE\b/i.test(params) || /^\d{8}$/.test(val)

  if (isDateOnly) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(val)
    if (!m) return null
    const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0)
    return Number.isNaN(date.getTime()) ? null : { date, allDay: true }
  }

  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i.exec(val)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2]) - 1
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6])
  const isUtc = Boolean(m[7])

  const date = isUtc
    ? new Date(Date.UTC(year, month, day, hour, minute, second))
    : new Date(year, month, day, hour, minute, second)
  return Number.isNaN(date.getTime()) ? null : { date, allDay: false }
}

export function parseIcsEvents(icsText: string): ParsedCalendarEvent[] {
  const lines = unfoldIcsLines(icsText)
  const events: ParsedCalendarEvent[] = []
  let inEvent = false
  let summary = ''
  let location = ''
  let status = ''
  let startParsed: { date: Date; allDay: boolean } | null = null
  let endParsed: { date: Date; allDay: boolean } | null = null

  for (const line of lines) {
    const upper = line.trim().toUpperCase()
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true
      summary = ''
      location = ''
      status = ''
      startParsed = null
      endParsed = null
      continue
    }
    if (upper === 'END:VEVENT') {
      if (inEvent && summary && startParsed && status !== 'CANCELLED') {
        const defaultDurationMs = startParsed.allDay ? 24 * 60 * 60_000 : 60 * 60_000
        const end = endParsed?.date ?? new Date(startParsed.date.getTime() + defaultDurationMs)
        events.push({
          title: summary,
          start: startParsed.date,
          end: end.getTime() > startParsed.date.getTime() ? end : new Date(startParsed.date.getTime() + defaultDurationMs),
          allDay: startParsed.allDay,
          location: location || 'Calendar',
        })
      }
      inEvent = false
      continue
    }
    if (!inEvent) continue

    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) continue
    const propPart = line.slice(0, colonIdx)
    const valuePart = line.slice(colonIdx + 1)
    const semiIdx = propPart.indexOf(';')
    const propName = (semiIdx >= 0 ? propPart.slice(0, semiIdx) : propPart).trim().toUpperCase()
    const propParams = semiIdx >= 0 ? propPart.slice(semiIdx + 1) : ''

    if (propName === 'SUMMARY') summary = unescapeIcsText(valuePart)
    else if (propName === 'LOCATION') location = unescapeIcsText(valuePart)
    else if (propName === 'STATUS') status = valuePart.trim().toUpperCase()
    else if (propName === 'DTSTART') startParsed = parseIcsDate(valuePart, propParams)
    else if (propName === 'DTEND') endParsed = parseIcsDate(valuePart, propParams)
  }

  return events.sort((a, b) => a.start.getTime() - b.start.getTime())
}

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function formatStartsIn(start: Date, end: Date, now: Date, allDay: boolean): { label: string; live: boolean } {
  const nowMs = now.getTime()
  const startMs = start.getTime()
  const endMs = end.getTime()

  if (nowMs >= startMs && nowMs < endMs) {
    return { label: allDay ? 'Today' : 'Live', live: true }
  }

  const diffMin = Math.max(1, Math.round((startMs - nowMs) / 60_000))
  if (diffMin < 60) return { label: `in ${diffMin}m`, live: false }
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return { label: `in ${diffHr}h`, live: false }
  const diffDays = Math.round(diffHr / 24)
  return { label: diffDays === 1 ? 'Tomorrow' : `in ${diffDays}d`, live: false }
}

export function extractUpcomingCalendarEvents(icsText: string, now = new Date(), limit = 4): CalendarTileEvent[] {
  const nowMs = now.getTime()
  const horizonMs = nowMs + 14 * 24 * 60 * 60_000
  const parsed = parseIcsEvents(icsText)

  return parsed
    .filter(ev => ev.end.getTime() > nowMs && ev.start.getTime() <= horizonMs)
    .slice(0, Math.max(1, limit))
    .map((ev) => {
      const badge = formatStartsIn(ev.start, ev.end, now, ev.allDay)
      return {
        title: ev.title,
        time: ev.allDay ? 'All day' : formatClock(ev.start),
        location: ev.location,
        startsIn: badge.label,
        live: badge.live,
      }
    })
}
