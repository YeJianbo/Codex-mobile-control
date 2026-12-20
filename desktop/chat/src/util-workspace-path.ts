/**
 * Local shim for @deepseek-ai/dsh-util-workspace-path.
 * The desktop gateway chat has no workspace file-URL API, so authored local
 * image paths do not resolve (upstream AssistantMarkdown treats undefined
 * the same way). Gateway-delivered attachments render through loadImage.
 */
export function fileMediaUrl(_base: string, _path: string): string | undefined {
  return undefined
}
