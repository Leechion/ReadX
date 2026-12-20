// Theme colors shared by every canvas glass control; light/dark match the hero slider.
export type GlassThemeName = 'light' | 'dark'

export type GlassTokens = {
  /** Page color the glass refracts where nothing is drawn beneath it. */
  surface: string
  track: string
  accent: string
  accentDeep: string
  frostCenter: string
  frostEdge: string
  text: string
  textMuted: string
  well: string
}

export const glassTokens: Record<GlassThemeName, GlassTokens> = {
  light: {
    surface: '#dedfe2',
    track: '#c6c5c9',
    accent: '#18181B',
    accentDeep: '#000000',
    frostCenter: '#fafafa',
    frostEdge: '#e4e4e7',
    text: '#111113',
    textMuted: '#71717A',
    well: 'rgba(0, 0, 0, 0.06)',
  },
  dark: {
    surface: '#17171a',
    track: '#34343a',
    accent: '#F4F4F5',
    accentDeep: '#A1A1AA',
    frostCenter: '#2a2a2f',
    frostEdge: '#1c1c20',
    text: '#fafafa',
    textMuted: '#8d8d95',
    well: 'rgba(255, 255, 255, 0.08)',
  },
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h.slice(0, 6), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}
