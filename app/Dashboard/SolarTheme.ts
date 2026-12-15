/**
 * Pure TypeScript NOAA astronomical sunrise/sunset calculator implementing
 * Spatie Laravel Dashboard's `auto` theme mode (light while sun is up, dark after sunset).
 */
export interface SolarThemeResult {
  resolvedTheme: 'light' | 'dark'
  sunriseIso: string
  sunsetIso: string
  nextSwitchIso: string
  sunElevationDeg: number
}

const DEG2RAD = Math.PI / 180
const RAD2DEG = 180 / Math.PI

function julianDay(date: Date): number {
  return date.getTime() / 86_400_000 + 2_440_587.5
}

function solarElevationAt(lat: number, lng: number, date: Date): number {
  const jd = julianDay(date)
  const n = jd - 2_451_545.0
  const meanLon = (280.460 + 0.9856474 * n) % 360
  const meanAnom = ((357.528 + 0.9856003 * n) % 360) * DEG2RAD
  const eclipticLon = (meanLon + 1.915 * Math.sin(meanAnom) + 0.020 * Math.sin(2 * meanAnom)) * DEG2RAD
  const obliquity = (23.439 - 0.0000004 * n) * DEG2RAD
  const sinDec = Math.sin(obliquity) * Math.sin(eclipticLon)
  const dec = Math.asin(sinDec)

  const gmst = (18.697374558 + 24.06570982441908 * n) % 24
  const ra = Math.atan2(Math.cos(obliquity) * Math.sin(eclipticLon), Math.cos(eclipticLon)) * RAD2DEG / 15
  let hourAngle = ((gmst + lng / 15 - ra) * 15) % 360
  if (hourAngle > 180) hourAngle -= 360
  if (hourAngle < -180) hourAngle += 360

  const latRad = lat * DEG2RAD
  const haRad = hourAngle * DEG2RAD
  const sinAlt = Math.sin(latRad) * Math.sin(dec) + Math.cos(latRad) * Math.cos(dec) * Math.cos(haRad)
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) * RAD2DEG
}

/** Compute sunrise, sunset, and current light/dark state for `(lat, lng)` at `now`. */
export function resolveSolarTheme(lat: number, lng: number, now = new Date()): SolarThemeResult {
  const safeLat = Math.max(-89.9, Math.min(89.9, Number.isFinite(lat) ? lat : 37.7749))
  const safeLng = Math.max(-180, Math.min(180, Number.isFinite(lng) ? lng : -122.4194))
  const elevation = solarElevationAt(safeLat, safeLng, now)
  const isDay = elevation > -0.833 // standard atmospheric refraction horizon

  // Sample the local solar day in 10-minute increments for exact sunrise/sunset crossings.
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0))
  let sunrise = new Date(dayStart.getTime() + 6.5 * 3600_000)
  let sunset = new Date(dayStart.getTime() + 18.5 * 3600_000)
  let prevElev = solarElevationAt(safeLat, safeLng, dayStart)

  for (let m = 10; m <= 1440; m += 10) {
    const sample = new Date(dayStart.getTime() + m * 60_000)
    const elev = solarElevationAt(safeLat, safeLng, sample)
    if (prevElev <= -0.833 && elev > -0.833) sunrise = sample
    if (prevElev >= -0.833 && elev < -0.833) sunset = sample
    prevElev = elev
  }

  const nextSwitch = isDay
    ? (sunset > now ? sunset : new Date(sunset.getTime() + 86_400_000))
    : (sunrise > now ? sunrise : new Date(sunrise.getTime() + 86_400_000))

  return {
    resolvedTheme: isDay ? 'light' : 'dark',
    sunriseIso: sunrise.toISOString(),
    sunsetIso: sunset.toISOString(),
    nextSwitchIso: nextSwitch.toISOString(),
    sunElevationDeg: Number(elevation.toFixed(2)),
  }
}

export function resolveBoardTheme(
  mode: 'light' | 'dark' | 'device' | 'auto',
  lat = 37.7749,
  lng = -122.4194,
  now = new Date(),
): { resolvedTheme: 'light' | 'dark'; solar?: SolarThemeResult } {
  if (mode === 'light') return { resolvedTheme: 'light' }
  if (mode === 'dark') return { resolvedTheme: 'dark' }
  if (mode === 'auto') {
    const solar = resolveSolarTheme(lat, lng, now)
    return { resolvedTheme: solar.resolvedTheme, solar }
  }
  return { resolvedTheme: 'dark' }
}
