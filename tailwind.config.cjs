/** Listflow design tokens (from listflow_design_system.md). */
const config = {
  content: ['./ui/index.html', './ui/src/**/*.js'],
  plugins: [require('@tailwindcss/forms'), require('@tailwindcss/container-queries')],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        'accent': '#F28B82',
        'light-primary': '#0037B0',
        'light-on-primary': '#FFFFFF',
        'light-primary-container': '#1D4ED8',
        'light-on-primary-container': '#CAD3FF',
        'light-secondary': '#AC3400',
        'light-on-secondary': '#FFFFFF',
        'light-secondary-container': '#FD6B36',
        'light-on-secondary-container': '#5D1900',
        'light-error': '#BA1A1A',
        'light-on-error': '#FFFFFF',
        'light-error-container': '#FFDAD6',
        'light-on-error-container': '#93000A',
        'light-background': '#FAF8FF',
        'light-on-background': '#1A1B23',
        'light-surface': '#FAF8FF',
        'light-surface-dim': '#D9D9E5',
        'light-surface-bright': '#FAF8FF',
        'light-surface-container-lowest': '#FFFFFF',
        'light-surface-container-low': '#F3F2FE',
        'light-surface-container': '#EDEDF9',
        'light-surface-container-high': '#E8E7F3',
        'light-surface-container-highest': '#E2E1ED',
        'light-on-surface': '#1A1B23',
        'light-surface-variant': '#E0E1F4',
        'light-on-surface-variant': '#434655',
        'light-outline': '#747686',
        'light-outline-variant': '#C4C5D7',
        'light-inverse-surface': '#2E3039',
        'light-inverse-on-surface': '#F0F0FB',
        'dark-primary': '#8AB4F8',
        'dark-on-primary': '#102542',
        'dark-primary-container': '#669DF6',
        'dark-on-primary-container': '#091930',
        'dark-secondary': '#F28B82',
        'dark-on-secondary': '#3B0A07',
        'dark-secondary-container': '#8C1D18',
        'dark-on-secondary-container': '#FFDAD6',
        'dark-error': '#F28B82',
        'dark-on-error': '#3B0A07',
        'dark-error-container': '#8C1D18',
        'dark-on-error-container': '#FFDAD6',
        'dark-background': '#202124',
        'dark-on-background': '#E8EAED',
        'dark-surface': '#202124',
        'dark-surface-dim': '#17181B',
        'dark-surface-bright': '#3C4043',
        'dark-surface-container-lowest': '#303134',
        'dark-surface-container-low': '#292A2D',
        'dark-surface-container': '#303134',
        'dark-surface-container-high': '#35363A',
        'dark-surface-container-highest': '#3C4043',
        'dark-on-surface': '#E8EAED',
        'dark-surface-variant': '#3C4043',
        'dark-on-surface-variant': '#BDC1C6',
        'dark-outline': '#80868B',
        'dark-outline-variant': '#3C4043',
        'dark-inverse-surface': '#E8EAED',
        'dark-inverse-on-surface': '#202124',
      },
      // Variables, so an IDE host can use its own, smaller corners (ui/src/styles.css).
      borderRadius: {
        'sm': 'var(--radius-sm, 6px)',
        'DEFAULT': 'var(--radius, 8px)',
        'md': 'var(--radius-md, 12px)',
        'lg': 'var(--radius-lg, 16px)',
        'xl': 'var(--radius-xl, 20px)',
        'full': '9999px',
      },
      spacing: {
        'gutter-xs': '4px',
        'gutter-sm': '8px',
        'gutter-md': '12px',
        'gutter-lg': '16px',
        'gutter-xl': '24px',
        'section': '32px',
        'page-margin': '24px',
      },
      fontFamily: {
        'display': ['"Space Grotesk"', 'sans-serif'],
        'headline': ['"Space Grotesk"', 'sans-serif'],
        'title': ['"Space Grotesk"', 'sans-serif'],
        'body': ['"Work Sans"', 'sans-serif'],
        'label': ['"Work Sans"', 'sans-serif'],
        'mono': ['"Fira Code"', 'monospace'],
      },
      fontSize: {
        'display-lg': ['36px', { lineHeight: '42px', letterSpacing: '-0.5px', fontWeight: '700' }],
        'display-lg-mobile': ['28px', { lineHeight: '34px', letterSpacing: '-0.25px', fontWeight: '700' }],
        'headline-lg': ['24px', { lineHeight: '30px', letterSpacing: '-0.25px', fontWeight: '600' }],
        'headline-md': ['18px', { lineHeight: '24px', letterSpacing: '-0.15px', fontWeight: '600' }],
        'title-md': ['16px', { lineHeight: '22px', letterSpacing: '0px', fontWeight: '600' }],
        'body-lg': ['15px', { lineHeight: '24px', letterSpacing: '0px', fontWeight: '400' }],
        'body-md': ['14px', { lineHeight: '21px', letterSpacing: '0px', fontWeight: '400' }],
        'body-sm': ['12px', { lineHeight: '18px', letterSpacing: '0px', fontWeight: '400' }],
        'label-lg': ['14px', { lineHeight: '20px', letterSpacing: '0.1px', fontWeight: '600' }],
        'label-md': ['12px', { lineHeight: '16px', letterSpacing: '0.2px', fontWeight: '500' }],
        'label-sm': ['11px', { lineHeight: '14px', letterSpacing: '0.3px', fontWeight: '500' }],
        'mono-md': ['12px', { lineHeight: '16px', letterSpacing: '0px', fontWeight: '500' }],
      },
      transitionDuration: {
        'state-change': '120ms',
        'surface-enter': '220ms',
        'surface-exit': '160ms',
      },
      transitionDelay: {
        'state-change': '0ms',
        'surface-enter': '0ms',
        'surface-exit': '0ms',
      },
      transitionTimingFunction: {
        'state-change': 'ease-out',
        'surface-enter': 'cubic-bezier(0.2, 0, 0, 1)',
        'surface-exit': 'cubic-bezier(0.3, 0, 1, 1)',
      },
    },
  },
};

/*
 * The `dark-*` colors are CSS variables, so the same classes can show the light palette: they hold the dark values
 * by default, and the matching `light-*` values where the host is light (a VS Code webview marks its body with
 * `vscode-light`; any host can set `data-theme="light"` on <html>). `light-*` has a twin for every `dark-*`.
 */
const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');
const colors = config.theme.extend.colors;
const darkValues = {};
const lightValues = {};
for (const name of Object.keys(colors).filter((n) => n.startsWith('dark-'))) {
  darkValues[`--c-${name}`] = channels(colors[name]);
  lightValues[`--c-${name}`] = channels(colors[`light-${name.slice('dark-'.length)}`]);
  colors[name] = `rgb(var(--c-${name}) / <alpha-value>)`;
}
config.plugins.push(({ addBase }) => addBase({
  ':root': darkValues,
  ":root[data-theme='light'], body.vscode-light, body.vscode-high-contrast-light": lightValues,
}));

module.exports = config;
