/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{astro,html,js,jsx,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg:       '#0b0b0c',
        surface:  '#131315',
        surface2: '#1a1a1d',
        surface3: '#222226',
        border:   '#29292c',
        border2:  '#38383d',
        orange:   '#f4631e',
        xcwhite:  '#f2efe9',
        muted:    '#8f8f9a',
        muted2:   '#a9a9b4',
        xcgreen:  '#2ecc71',
        xcred:    '#e74c3c',
        xcblue:   '#3498db',
        xcyellow: '#f1c40f',
      },
      fontFamily: {
        display: ['Bebas Neue', 'sans-serif'],
        mono:    ['DM Mono', 'monospace'],
        body:    ['Barlow', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
