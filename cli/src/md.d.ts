// esbuild's text loader (build.mjs): a .md import is its contents
declare module '*.md' {
  const text: string
  export default text
}
