/**
 * `import()` that survives TypeScript's CommonJS down-leveling. `@axlabs/venice-e2ee`
 * is an ESM-only package; a normal `import`/`require` would be rewritten to
 * `require()` and fail at runtime. Wrapping it in `new Function` keeps a true
 * dynamic `import()` in the emitted output.
 *
 * Kept in its own module because Vitest cannot run it; tests replace this file.
 */
export const importEsm = new Function('specifier', 'return import(specifier);') as <T>(
  specifier: string,
) => Promise<T>;
