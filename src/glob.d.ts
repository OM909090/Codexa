declare module 'glob' {
  interface GlobOptions {
    cwd?: string
    nodir?: boolean
    dot?: boolean
    ignore?: string | string[]
  }
  function glob(pattern: string, options?: GlobOptions): Promise<string[]>
  export default glob
  export = glob
}
