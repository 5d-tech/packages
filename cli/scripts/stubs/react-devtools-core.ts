// Build-time stand-in for `react-devtools-core`, an optional peer of Ink.
//
// Ink imports the package statically from its devtools module and loads that
// module only when `DEV=true`. A bundler still has to resolve the import, and
// leaving it external makes Node require the package at startup, which breaks
// an npm install that (correctly) does not have it. scripts/build.ts points
// the import here, so the bundle carries these no-ops instead.

export default {
  /** No-op: React DevTools is not part of the shipped CLI. */
  initialize(): void {},
  /** No-op: React DevTools is not part of the shipped CLI. */
  connectToDevTools(): void {},
};
