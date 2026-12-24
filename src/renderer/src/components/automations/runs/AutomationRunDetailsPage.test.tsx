// @vitest-environment happy-dom
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AutomationRunDetailsPage } from './AutomationRunDetailsPage'
import { makeAutomation, makeRun } from '../automations-page-fixtures'

afterEach(cleanup)

const noop = (): void => {}

// The first diagram loads the renderer's lazy chunks, which takes a minute on a cold transform.
it('draws run output without fetching the images it names', async () => {
  const automation = makeAutomation({})
  const run = makeRun({
    outputSnapshot: {
      format: 'plain_text',
      content:
        '![shot](https://attacker.example/a.png)\n\n```mermaid\nflowchart LR\n C@{ img: "https://attacker.example/b.png", h: 60 }\n```',
      capturedAt: 1,
      truncated: false
    }
  })
  const { container } = render(
    <AutomationRunDetailsPage
      back={{ label: 'Back', onBack: noop }}
      nav={null}
      automation={automation}
      run={run}
      runs={[run]}
      history={{
        automationId: automation.id,
        rowKey: null,
        ownerKey: null,
        authority: null,
        navigation: null,
        reloadToken: 0,
        runs: [run],
        notice: null
      }}
      relativeNow={1}
      hostLabel="Host"
      linkTarget={null}
      workspaceName={null}
      workspaceActionLabel={null}
      canRerun={false}
      isRerunPending={false}
      onRerun={noop}
      onOpenWorkspace={noop}
      onReviewSetup={noop}
      onSelectRun={noop}
    />,
    { wrapper: TooltipProvider }
  )
  await waitFor(() => expect(container.querySelector('.pele-shape-imageSquare')).not.toBeNull(), {
    timeout: 60_000
  })
  expect(container.querySelector('image, img')).toBeNull()
}, 90_000)
