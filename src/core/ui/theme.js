/**
 * Social Media Downloader — Platform-Agnostic Theme Helper
 * Applies plugin-declared accent tokens and user color-scheme preferences
 * onto Popup (:root) and Shadow DOM (:host) roots without embedding
 * platform-specific knowledge in Core.
 */

/**
 * @typedef {Object} PluginTheme
 * @property {string} accent           Calibrated primary accent for dark mode (WCAG AA with accentFg)
 * @property {string} accentLight      Calibrated primary accent for light mode (WCAG AA with accentFg)
 * @property {string} accentText       High-contrast accent text/icon color on dark surfaces (>= 4.5:1)
 * @property {string} accentTextLight  High-contrast accent text/icon color on light surfaces (>= 4.5:1)
 * @property {string} accentFg         Foreground text color over solid accent fill
 * @property {string} [accentHairline] Optional 2px top accent hairline (color or linear-gradient)
 */

/** @type {PluginTheme} */
export const DEFAULT_SMD_THEME = Object.freeze({
  accent: '#6366f1',
  accentLight: '#4f46e5',
  accentText: '#818cf8',
  accentTextLight: '#4338ca',
  accentFg: '#ffffff',
  accentHairline: 'linear-gradient(90deg, #e1306c, #1d6ef2, #e8480c)'
});

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const SAFE_FUNC_COLOR_RE = /^(?:rgb|rgba|hsl|hsla|oklch|oklab)\([0-9a-zA-Z.,%\s/-]+\)$/;
const SAFE_GRADIENT_RE = /^linear-gradient\([0-9a-zA-Z#.,%\s-]+\)$/;

/**
 * Validates that a theme color string is a safe CSS color literal.
 * @param {any} value
 * @returns {boolean}
 */
export function isSafeCssColor(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) || SAFE_FUNC_COLOR_RE.test(trimmed);
}

/**
 * Validates that a hairline string is a safe CSS color or linear-gradient.
 * @param {any} value
 * @returns {boolean}
 */
export function isSafeCssHairline(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return isSafeCssColor(trimmed) || SAFE_GRADIENT_RE.test(trimmed);
}

/**
 * Applies a plugin's semantic theme descriptor to a root element's CSS custom properties.
 * Falls back safely to DEFAULT_SMD_THEME for any omitted or invalid token.
 * @param {HTMLElement | null | undefined} targetEl
 * @param {Partial<PluginTheme> | null | undefined} theme
 */
export function applyPluginTheme(targetEl, theme) {
  const style = targetEl?.style;
  if (!style || typeof style.setProperty !== 'function') return;

  const t = theme && typeof theme === 'object' ? theme : DEFAULT_SMD_THEME;
  const accentDark = isSafeCssColor(t.accent) ? t.accent.trim() : DEFAULT_SMD_THEME.accent;
  const accentLight = isSafeCssColor(t.accentLight) ? t.accentLight.trim() : accentDark;
  const accentTextDark = isSafeCssColor(t.accentText) ? t.accentText.trim() : DEFAULT_SMD_THEME.accentText;
  const accentTextLight = isSafeCssColor(t.accentTextLight) ? t.accentTextLight.trim() : accentLight;
  const accentFg = isSafeCssColor(t.accentFg) ? t.accentFg.trim() : DEFAULT_SMD_THEME.accentFg;
  const accentHairline = isSafeCssHairline(t.accentHairline)
    ? String(t.accentHairline).trim()
    : accentDark;

  style.setProperty('--smd-accent-dark', accentDark);
  style.setProperty('--smd-accent-light', accentLight);
  style.setProperty('--smd-accent-text-dark', accentTextDark);
  style.setProperty('--smd-accent-text-light', accentTextLight);
  style.setProperty('--smd-accent-fg', accentFg);
  style.setProperty('--smd-accent-hairline', accentHairline);
}

/**
 * Normalizes a persisted colorScheme setting.
 * @param {any} scheme
 * @returns {'dark' | 'light' | 'system'}
 */
export function normalizeColorScheme(scheme) {
  if (scheme === 'light' || scheme === 'dark' || scheme === 'system') return scheme;
  return 'dark';
}

/**
 * Applies the active color scheme ('dark' | 'light' | 'system') to an element
 * and keeps <meta name="color-scheme"> synchronized when a document is provided.
 * @param {HTMLElement | null | undefined} targetEl
 * @param {'dark' | 'light' | 'system'} scheme
 * @param {Document | null} [doc=null]
 * @returns {'dark' | 'light' | 'system'}
 */
export function applyColorScheme(targetEl, scheme, doc = null) {
  const normalized = normalizeColorScheme(scheme);
  if (targetEl && typeof targetEl.setAttribute === 'function') {
    targetEl.setAttribute('data-color-scheme', normalized);
  }
  if (doc && typeof doc.querySelector === 'function') {
    const meta = doc.querySelector('meta[name="color-scheme"]');
    if (meta && typeof meta.setAttribute === 'function') {
      meta.setAttribute('content', normalized === 'system' ? 'dark light' : normalized);
    }
  }
  return normalized;
}

/**
 * Resolves the effective rendered scheme ('dark' | 'light') and returns its opposite
 * for a two-state header toggle button.
 * @param {'dark' | 'light' | 'system'} currentScheme
 * @param {boolean} [systemPrefersDark=true]
 * @returns {'dark' | 'light'}
 */
export function resolveNextColorScheme(currentScheme, systemPrefersDark = true) {
  const effective = currentScheme === 'system'
    ? (systemPrefersDark ? 'dark' : 'light')
    : normalizeColorScheme(currentScheme);
  return effective === 'dark' ? 'light' : 'dark';
}
