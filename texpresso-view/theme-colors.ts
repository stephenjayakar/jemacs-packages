import type { Theme } from "@jemacs/core"
import type { RgbFloat } from "./protocol"

const NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  green: "#008000",
  blue: "#0000ff",
  yellow: "#ffff00",
  cyan: "#00ffff",
  magenta: "#ff00ff",
  gray: "#808080",
  grey: "#808080",
  ivory: "#fffff0",
  ivory1: "#fffff0",
  snow: "#fffafa",
  ghostwhite: "#f8f8ff",
}

/**
 * Parse a CSS hex (`#rgb`, `#rrggbb`), `rgb(r, g, b)`, or basic named color
 * into TeXpresso's `[r, g, b]` float triple in `[0, 1]`.
 */
export function parseColorToRgbFloat(color: string | undefined): RgbFloat | null {
  if (!color) return null
  const trimmed = color.trim().toLowerCase()
  const hex = NAMED_COLORS[trimmed] ?? trimmed

  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(hex)
  if (hex6) {
    return [
      parseInt(hex6[1]!, 16) / 255,
      parseInt(hex6[2]!, 16) / 255,
      parseInt(hex6[3]!, 16) / 255,
    ]
  }

  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(hex)
  if (hex3) {
    return [
      parseInt(hex3[1]! + hex3[1]!, 16) / 255,
      parseInt(hex3[2]! + hex3[2]!, 16) / 255,
      parseInt(hex3[3]! + hex3[3]!, 16) / 255,
    ]
  }

  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(hex)
  if (rgb) {
    return [
      Math.max(0, Math.min(255, Number(rgb[1]!))) / 255,
      Math.max(0, Math.min(255, Number(rgb[2]!))) / 255,
      Math.max(0, Math.min(255, Number(rgb[3]!))) / 255,
    ]
  }

  return null
}

/**
 * Extract `[bg, fg]` RGB float tuples from Jemacs's active theme.
 * Returns null if either default face color is unspecified or unparseable.
 */
export function themeToTexColors(theme: Theme | undefined): { bg: RgbFloat; fg: RgbFloat } | null {
  const def = theme?.faces?.default
  const bg = parseColorToRgbFloat(def?.bg)
  const fg = parseColorToRgbFloat(def?.fg)
  if (!bg || !fg) return null
  return { bg, fg }
}
