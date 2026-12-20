/** Local shim for @deepseek-ai/dsh-util-values (only assertNever is used). */
export function assertNever(value: unknown): never {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`)
}
