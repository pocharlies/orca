import React, { useContext } from 'react'
import MermaidBlock from '@/components/editor/diagrams/MermaidBlock'
import { useMermaidDiagramExpand } from '@/components/editor/diagrams/use-mermaid-diagram-expand'
import { cn } from '@/lib/class-names'
import { CommentMarkdownMermaidImagesContext } from './comment-markdown-mermaid-policy'

export default function CommentMermaidBlock({
  content,
  className,
  pendingContent,
  renderEnabled = true
}: {
  content: string
  className?: string
  pendingContent?: React.ReactNode
  renderEnabled?: boolean
}): React.JSX.Element {
  const expand = useMermaidDiagramExpand()
  const renderImages = useContext(CommentMarkdownMermaidImagesContext)

  if (pendingContent === undefined) {
    return (
      <div className={cn(className)}>
        <MermaidBlock content={content} renderImages={renderImages} onExpand={expand} />
      </div>
    )
  }

  return (
    <MermaidBlock
      content={content}
      className={className}
      pendingContent={pendingContent}
      renderEnabled={renderEnabled}
      renderImages={renderImages}
      onExpand={expand}
    />
  )
}
