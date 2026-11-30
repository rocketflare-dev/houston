// Shows each image from another origin under `root` as a "[image: host]" link instead (shared/external-images.ts).
// drizzle-cube's markdown (notebook blocks, markdown cards, chat) offers no override for <img>, so this watches the DOM:
// the image is hidden and its src removed, and a link is put after it. The CSP has already refused the load.
import { externalImageLabel } from '../../shared/external-images'

const MARK = 'data-hs-image-link'

function replace(img: HTMLImageElement) {
  const src = img.getAttribute('src')
  if (!src) return
  const label = externalImageLabel(src, location.origin)
  if (!label) return
  const a = document.createElement('a')
  a.setAttribute(MARK, '')
  a.href = new URL(src, location.origin).href
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  a.className = 'link font-mono text-[12px]'
  a.textContent = label
  if (img.alt) a.title = img.alt
  img.removeAttribute('src')
  img.removeAttribute('srcset')
  img.hidden = true
  img.after(a)
}

/** Watches `root` until the returned function is called. */
export function guardExternalImages(root: Node = document.body): () => void {
  const scan = (n: Node) => {
    if (n instanceof HTMLImageElement) replace(n)
    else if (n instanceof Element) n.querySelectorAll('img').forEach(replace)
  }
  scan(root)
  const mo = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes' && m.target instanceof HTMLImageElement) replace(m.target)
      m.addedNodes.forEach(scan)
      // an image React removed takes its link with it
      m.removedNodes.forEach((n) => {
        if (n instanceof HTMLImageElement && n.hidden && m.nextSibling instanceof Element && m.nextSibling.hasAttribute(MARK)) m.nextSibling.remove()
      })
    }
  })
  mo.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
  return () => mo.disconnect()
}
