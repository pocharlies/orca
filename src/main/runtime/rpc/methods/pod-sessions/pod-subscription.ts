import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'

const CALL_TIMEOUT_MS = 60_000

/** Subscribes on the pod's Orca; `ended` runs once, when that stream stops for any reason but
 *  the returned close. */
export function subscribeToPod(
  environment: string,
  method: string,
  params: unknown,
  emit: (result: unknown) => void,
  ended: () => void
): () => void {
  let closed = false
  let close = (): void => {}
  const stop = (): void => {
    if (!closed) {
      closed = true
      close()
      ended()
    }
  }
  void import('../../../../ipc/runtime-environments/requests/runtime-environment-transport-routing')
    .then(({ subscribeRuntimeEnvironment }) =>
      subscribeRuntimeEnvironment(
        getAppEnvironment().getPath('userData'),
        environment,
        method,
        params,
        CALL_TIMEOUT_MS,
        {
          onEvent: (event) => {
            if (closed) {
              return
            }
            if (event.type === 'response' && event.response.ok) {
              emit(event.response.result)
            } else if (event.type !== 'binary') {
              stop()
            }
          },
          onClose: stop
        }
      )
    )
    .then((subscription) => {
      if (closed) {
        subscription.close()
      } else {
        close = () => subscription.close()
      }
    })
    .catch((error: unknown) => {
      console.warn(`[pod-sessions] no ${method} stream from ${environment}`, error)
      stop()
    })
  return () => {
    closed = true
    close()
  }
}
