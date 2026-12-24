import { createContext } from 'react'

export const CommentMarkdownMermaidContext = createContext(true)
export const CommentMarkdownMermaidSourceContext = createContext(false)
// Why: an image-shape node makes the drawn SVG fetch its URL.
export const CommentMarkdownMermaidImagesContext = createContext(true)
