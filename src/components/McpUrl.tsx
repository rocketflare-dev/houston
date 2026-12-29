import { useState } from 'react'

/** The MCP server's URL, to paste into a client. */
export function McpUrl({ url }: { url: string }) {
  const [copied, setCopied] = useState<boolean | null>(null)
  const copy = () =>
    navigator.clipboard.writeText(url).then(
      () => setCopied(true),
      () => setCopied(false),
    )
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-muted">Server URL</span>
      <code className="select-all break-all">{url}</code>
      <button type="button" className="btn btn-xs" onClick={copy} aria-label="Copy the server URL">
        Copy
      </button>
      <span className="text-muted text-[12px]" role="status">
        {copied === null ? '' : copied ? 'Copied' : 'Couldn’t copy: select the URL instead'}
      </span>
    </div>
  )
}
