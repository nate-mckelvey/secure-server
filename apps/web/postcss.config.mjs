// Tailwind v4 PostCSS plugin (P0-11(b) / P0-16 design-system task).
//
// Tailwind v4 ships its own PostCSS plugin and does its own vendor prefixing
// via Lightning CSS internally — autoprefixer is not required.

export default {
  plugins: {
    '@tailwindcss/postcss': {},
  },
};
