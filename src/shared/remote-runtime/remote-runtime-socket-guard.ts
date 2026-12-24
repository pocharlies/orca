import type WebSocket from 'ws'

/** A throw inside a socket or timer event is uncaught, which stops a headless server and every
 *  chat on it: it fails that one connection instead. */
export function guardSocketEvent(run: () => void, fail: (error: Error) => void = () => {}): void {
  try {
    run()
  } catch (error) {
    console.warn('[remote-runtime] A connection event failed:', error)
    try {
      fail(error instanceof Error ? error : new Error(String(error)))
    } catch (failure) {
      console.warn('[remote-runtime] Failing that connection failed too:', failure)
    }
  }
}

type SocketListeners = {
  open: () => void
  error: (error: Error) => void
  close: (code: number, reason: Buffer) => void
  message: (data: WebSocket.RawData, isBinary: boolean) => void
  ping?: () => void
  pong?: () => void
}

/** The only way a dial listens to its socket. Returns the detach. */
export function listenToSocket(
  socket: WebSocket,
  listeners: SocketListeners,
  fail: (error: Error) => void
): () => void {
  const safe =
    <A extends unknown[]>(listener: ((...args: A) => void) | undefined) =>
    (...args: A): void =>
      guardSocketEvent(() => listener?.(...args), fail)
  const open = safe(listeners.open)
  const error = safe(listeners.error)
  const close = safe(listeners.close)
  const message = safe(listeners.message)
  const ping = safe(listeners.ping)
  const pong = safe(listeners.pong)
  socket.once('open', open)
  // Never `once`: a second error with no listener is itself uncaught.
  socket.on('error', error)
  socket.on('close', close)
  socket.on('message', message)
  socket.on('ping', ping)
  socket.on('pong', pong)
  return () => {
    socket.off('open', open)
    socket.off('error', error)
    socket.off('close', close)
    socket.off('message', message)
    socket.off('ping', ping)
    socket.off('pong', pong)
  }
}
