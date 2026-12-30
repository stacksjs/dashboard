import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

const WEB_TEMPLATES = [
  'resources/views/index.stx',
  'resources/views/leaderboard.stx',
  'resources/views/settings.stx',
  'resources/views/home.stx',
  'resources/views/login.stx',
  'resources/views/register.stx',
  'resources/views/layouts/default.stx',
  'resources/components/AuthNav.stx',
  'resources/components/Dashboard/Tiles/AiTokenUsageTile.stx',
  'resources/components/Dashboard/Auth/Login.stx',
  'resources/components/Dashboard/Auth/Register.stx',
  'resources/components/Dashboard/Auth/ForgotPassword.stx',
  'resources/components/Dashboard/Auth/ResetPassword.stx',
]

const HTML_HEAD_FILES = [
  'resources/partials/head.stx',
  'resources/views/index.stx',
  'resources/views/leaderboard.stx',
  'resources/views/settings.stx',
]

describe('Web Favicon Parity & Micro-Interaction Transition Contracts', () => {
  test('derives web favicons from resources/assets/images/app-icon.png and links them in every HTML head', () => {
    const appIconPath = resolve(ROOT, 'resources/assets/images/app-icon.png')
    const icoPath = resolve(ROOT, 'public/favicon.ico')
    const png32Path = resolve(ROOT, 'public/favicon-32x32.png')
    const appleTouchPath = resolve(ROOT, 'public/apple-touch-icon.png')
    const svgPath = resolve(ROOT, 'public/favicon.svg')
    const logoSvgPath = resolve(ROOT, 'public/images/logos/favicon.svg')
    const logoDarkSvgPath = resolve(ROOT, 'public/images/logos/favicon-dark.svg')

    for (const file of [appIconPath, icoPath, png32Path, appleTouchPath, svgPath, logoSvgPath, logoDarkSvgPath]) {
      expect(existsSync(file)).toBe(true)
    }

    // Multi-size ICO header: type 1, 3 entries (16x16, 32x32, 48x48), and 32x32 payload matches favicon-32x32.png
    const ico = readFileSync(icoPath)
    const png32 = readFileSync(png32Path)
    expect(ico.readUInt16LE(0)).toBe(0)
    expect(ico.readUInt16LE(2)).toBe(1)
    expect(ico.readUInt16LE(4)).toBe(3)
    expect(ico.includes(png32)).toBe(true)

    // Keep all SVG favicon copies identical with canonical deep-navy plate matching app-icon.png
    const svg = readFileSync(svgPath, 'utf8')
    expect(svg).toContain('#002D72')
    expect(svg).toContain('#F4F5F7')
    expect(readFileSync(logoSvgPath, 'utf8')).toBe(svg)
    expect(readFileSync(logoDarkSvgPath, 'utf8')).toBe(svg)

    // Every HTML head declares favicon.ico, favicon-32x32.png, favicon.svg, and apple-touch-icon.png
    for (const rel of HTML_HEAD_FILES) {
      const html = readFileSync(resolve(ROOT, rel), 'utf8')
      expect(html).toContain('/favicon.ico')
      expect(html).toContain('/favicon-32x32.png')
      expect(html).toContain('/favicon.svg')
      expect(html).toContain('/apple-touch-icon.png')
    }
  })

  test('enforces explicit 150ms ease-in-out transitions and motion-reduce support on every hovered web control', () => {
    const violations: string[] = []
    let totalHoverRefs = 0
    let totalTransitionRefs = 0

    for (const rel of WEB_TEMPLATES) {
      const src = readFileSync(resolve(ROOT, rel), 'utf8')
      const lines = src.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!
        const hoverMatches = line.match(/hover:/g)
        const transMatches = line.match(/transition/g)
        if (hoverMatches) totalHoverRefs += hoverMatches.length
        if (transMatches) totalTransitionRefs += transMatches.length

        if (hoverMatches && !line.includes('transition-')) {
          violations.push(`${rel}:${i + 1} has hover: without transition-colors/transition-all`)
        }
        if (hoverMatches && !line.includes('duration-150')) {
          violations.push(`${rel}:${i + 1} has hover: without duration-150`)
        }
        if (hoverMatches && !line.includes('ease-in-out')) {
          violations.push(`${rel}:${i + 1} has hover: without ease-in-out`)
        }
        if (hoverMatches && !line.includes('motion-reduce:transition-none')) {
          violations.push(`${rel}:${i + 1} has hover: without motion-reduce:transition-none`)
        }
      }
    }

    expect(violations).toEqual([])
    expect(totalHoverRefs).toBeGreaterThanOrEqual(90)
    expect(totalTransitionRefs).toBeGreaterThanOrEqual(totalHoverRefs)

    // Verify CSS foundations enforce 150ms ease-in-out, focus-visible, disabled suppression, light mode, and reduced motion
    const dashCss = readFileSync(resolve(ROOT, 'public/assets/styles/dashboard.css'), 'utf8')
    expect(dashCss).toContain('transition-duration: 150ms;')
    expect(dashCss).toContain('transition-timing-function: ease-in-out;')
    expect(dashCss).toContain(':focus-visible')
    expect(dashCss).toContain('button:disabled')
    expect(dashCss).toContain('[data-color-mode="light"]')
    expect(dashCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(dashCss).not.toContain('—')

    for (const authFile of ['resources/components/Dashboard/Auth/AuthCard.stx', 'resources/components/Dashboard/Auth/TwoFactorLogin.stx']) {
      const css = readFileSync(resolve(ROOT, authFile), 'utf8')
      expect(css).toContain('150ms ease-in-out')
      expect(css).toContain(':active:not(:disabled)')
      expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    }
  })
})
