/** Small helpers shared by the Sequence client. */

export function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

export interface SocketHandlers {
  onView: (view: unknown) => void;
  onError: (error: string) => void;
  onConnectionChange?: (connected: boolean) => void;
}

/**
 * Connects to the room websocket and delivers every personalized view.
 * Reconnects automatically; the server re-sends the current view on join,
 * so a phone that drops mid-game lands back in its seat.
 */
export function connectRoomSocket(
  pin: string,
  token: string,
  handlers: SocketHandlers,
): { send: (msg: unknown) => void; close: () => void } {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const qs = new URLSearchParams({ pin, token }).toString();
  let closedByUs = false;
  let retryMs = 500;
  let ws: WebSocket | null = null;

  const open = (): void => {
    ws = new WebSocket(`${proto}//${location.host}/ws?${qs}`);
    ws.onopen = () => {
      retryMs = 500;
      handlers.onConnectionChange?.(true);
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          type?: string;
          view?: unknown;
          error?: string;
        };
        if (msg.type === "view" && msg.view) handlers.onView(msg.view);
        if (msg.type === "error" && msg.error) handlers.onError(msg.error);
      } catch {
        /* ignore */
      }
    };
    ws.onclose = () => {
      handlers.onConnectionChange?.(false);
      if (!closedByUs) {
        setTimeout(open, retryMs);
        retryMs = Math.min(retryMs * 2, 5000);
      }
    };
  };
  open();

  return {
    send: (msg: unknown) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    },
    close: () => {
      closedByUs = true;
      ws?.close();
    },
  };
}
