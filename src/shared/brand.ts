export const AGY_CONTROL_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" fill="none">
  <defs>
    <linearGradient id="agyBg" x1="16" y1="16" x2="112" y2="112" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#2563EB" />
      <stop offset="100%" stop-color="#4F46E5" />
    </linearGradient>
  </defs>
  <rect x="14" y="14" width="100" height="100" rx="24" fill="url(#agyBg)" />
  <rect x="14.75" y="14.75" width="98.5" height="98.5" rx="23.25" stroke="#FFFFFF" stroke-opacity="0.22" stroke-width="1.5" />
  <line x1="36" y1="44" x2="92" y2="44" stroke="#E0E7FF" stroke-width="5" stroke-linecap="round" />
  <circle cx="52" cy="44" r="7.5" fill="#FFFFFF" stroke="#1E3A8A" stroke-width="2.5" />
  <line x1="36" y1="64" x2="92" y2="64" stroke="#E0E7FF" stroke-width="5" stroke-linecap="round" />
  <circle cx="78" cy="64" r="7.5" fill="#34D399" stroke="#FFFFFF" stroke-width="2.5" />
  <line x1="36" y1="84" x2="92" y2="84" stroke="#E0E7FF" stroke-width="5" stroke-linecap="round" />
  <circle cx="60" cy="84" r="7.5" fill="#FFFFFF" stroke="#1E3A8A" stroke-width="2.5" />
</svg>\n`;

export const AGY_CONTROL_WEB_MANIFEST = JSON.stringify(
  {
    name: 'AGY Control — Antigravity Management Console',
    short_name: 'AGY Control',
    description:
      'Dedicated desktop & web management application for Google Antigravity',
    start_url: '/',
    display: 'standalone',
    background_color: '#0d1117',
    theme_color: '#2563EB',
    icons: [
      {
        src: '/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any maskable',
      },
    ],
  },
  null,
  2,
);
