import type { ReactNode } from 'react'
import {
  CommentMarkdownCarouselImageContext,
  type CommentMarkdownCarouselImageRenderer
} from '@/components/comment-markdown/comment-markdown-code-renderers'
import { CommentMarkdownMermaidImagesContext } from '@/components/comment-markdown/comment-markdown-mermaid-policy'
import { NativeChatMarkdownImage } from './NativeChatMarkdownImage'

const renderCarouselImage: CommentMarkdownCarouselImageRenderer = (image) => (
  <NativeChatMarkdownImage src={image.src} alt={image.alt} />
)

/** What chat Markdown may fetch: a diagram has no "Load image" to ask first, so it names none. */
export function NativeChatImagePolicy({
  renderImages,
  children
}: {
  renderImages: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <CommentMarkdownMermaidImagesContext.Provider value={false}>
      <CommentMarkdownCarouselImageContext.Provider
        value={!renderImages ? false : renderCarouselImage}
      >
        {children}
      </CommentMarkdownCarouselImageContext.Provider>
    </CommentMarkdownMermaidImagesContext.Provider>
  )
}
