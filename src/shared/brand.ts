export const AGY_CONTROL_ARCH_PATH_32 =
  'M16 7.1C18.7 7.1 20.4 8.9 21.9 12C24 16 26 20.3 28.1 24.4C28.3 24.8 28.1 24.9 27.5 24.9H25.8C25.2 24.9 24.7 24.5 24.1 23.7C22.2 20.8 20 16.7 18.2 15.6C17.4 15.2 16.7 15.1 16 15.1C15.3 15.1 14.6 15.2 13.8 15.6C12 16.7 9.8 20.8 7.9 23.7C7.3 24.5 6.8 24.9 6.2 24.9H4.5C3.9 24.9 3.7 24.8 3.9 24.4C6 20.3 8 16 10.1 12C11.6 8.9 13.3 7.1 16 7.1Z';

export const AGY_CONTROL_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" fill="none">
  <rect x="14" y="14" width="100" height="100" rx="24" fill="#000000" />
  <rect x="14.75" y="14.75" width="98.5" height="98.5" rx="23.25" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="1.5" />
  <path fill="#FFFFFF" d="M64 43.8C70.2 43.8 74 47.8 77.5 55C82.1 64 86.8 73.8 91.4 83C91.9 83.9 91.4 84.3 90.2 84.3H86.2C84.8 84.3 83.7 83.4 82.4 81.4C78.2 74.9 73.2 65.6 68.9 63.2C67.1 62.1 65.6 62 64 62C62.4 62 60.9 62.1 59.1 63.2C54.8 65.6 49.8 74.9 45.6 81.4C44.3 83.4 43.2 84.3 41.8 84.3H37.8C36.6 84.3 36.1 83.9 36.6 83C41.2 73.8 45.9 64 50.5 55C54 47.8 57.8 43.8 64 43.8Z" />
</svg>\n`;

export const AGY_CONTROL_WEB_MANIFEST = JSON.stringify(
  {
    name: 'AGY Control — Antigravity Management Console',
    short_name: 'AGY Control',
    description:
      'Minimal monochrome control center for Google Antigravity',
    start_url: '/',
    display: 'standalone',
    background_color: '#0a0a0a',
    theme_color: '#0a0a0a',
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
