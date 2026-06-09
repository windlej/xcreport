/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{astro,html,js,jsx,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg:       '#0a0a0b',
        surface:  '#131315',
        surface2: '#1a1a1d',
        surface3: '#222226',
        border:   '#272729',
        border2:  '#333337',
        orange:   '#f4631e',
        xcwhite:  '#f0ede8',
        muted:    '#6e6e78',
        muted2:   '#9a9aa8',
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
