import { useEffect, useState, useRef, useCallback } from 'react';
import { useProjectScope } from './project-scope-context.js';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';

// ─── Types ─────────────────────────────────────────────────────────

export type WebSocketStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

export interface UseWebSocketOptions<TReceive> {
  /** Enable/disable auto-connect on mount (default: true) */
  enabled?: boolean;
  /** Auto-reconnect on close/error (default: false) */
  reconnect?: boolean;
  /** Max reconnect attempts (default: 5) */
  maxReconnects?: number;
  /** Base reconnect delay in ms, doubles each attempt (default: 2000) */
  reconnectIntervalMs?: number;
  /** WebSocket sub-protocols */
  protocols?: string | string[];
  /** Parse incoming messages (default: JSON.parse) */
  parse?: (raw: string) => TReceive;
  /** Serialize outgoing messages (default: JSON.stringify) */
  serialize?: (data: unknown) => string;
  /** Max messages to keep in history (default: 100) */
  maxMessages?: number;
  /** Called on each received message */
  onMessage?: (data: TReceive) => void;
  /** Called on connection open */
  onOpen?: (event: Event) => void;
  /** Called on connection close */
  onClose?: (event: CloseEvent) => void;
  /** Called on error */
  onError?: (event: Event) => void;
}

export interface UseWebSocketReturn<TSend, TReceive> {
  /** Send a typed message (auto-serialized) */
  send: (data: TSend) => void;
  /** Send a raw string */
  sendRaw: (data: string | ArrayBufferLike | Blob) => void;
  /** Received messages (most recent last) */
  messages: TReceive[];
  /** Latest received message */
  latest: TReceive | undefined;
  /** Connection status */
  status: WebSocketStatus;
  /** Shorthand: status === 'connected' */
  isConnected: boolean;
  /** Last error event */
  error: Event | null;
  /** Manually open the connection */
  connect: () => void;
  /** Manually close the connection */
  disconnect: (code?: number, reason?: string) => void;
  /** Clear message history */
  clear: () => void;
  /** Current reconnect attempt count */
  reconnectCount: number;
}

// ─── Hook ──────────────────────────────────────────────────────────

/**
 * Generic WebSocket hook for bidirectional communication.
 *
 * Pass `null` as url to keep the hook mounted but inactive.
 *
 * @example
 * ```tsx
 * // Agent chat
 * const { send, messages, isConnected } = useWebSocket<UserMsg, AgentMsg>(
 *   sessionId ? `ws://localhost:4000/agent/${sessionId}` : null,
 * );
 * send({ type: 'user_message', text: input });
 *
 * // With reconnect and callbacks
 * const { messages, status } = useWebSocket<Command, StatusEvent>(
 *   '/ws/deploy',
 *   {
 *     reconnect: true,
 *     onMessage: (msg) => msg.done && showNotification('Deploy finished'),
 *   },
 * );
 * ```
 */
export function useWebSocket<TSend = unknown, TReceive = unknown>(
  url: string | null,
  options: UseWebSocketOptions<TReceive> = {},
): UseWebSocketReturn<TSend, TReceive> {
  const projectId = useProjectScope();
  const resolvedUrl = url ? resolveProjectWsUrl(url, projectId) : null;
  const projectScopeError = Boolean(projectId && url && !resolvedUrl && isPluginWebSocketUrl(url));
  const {
    enabled = true,
    reconnect = false,
    maxReconnects = 5,
    reconnectIntervalMs = 2000,
    protocols,
    parse = defaultParse,
    serialize = defaultSerialize,
    maxMessages = 100,
    onMessage,
    onOpen,
    onClose,
    onError,
  } = options;

  const [messages, setMessages] = useState<TReceive[]>([]);
  const [latest, setLatest] = useState<TReceive | undefined>(undefined);
  const [status, setStatus] = useState<WebSocketStatus>('disconnected');
  const [error, setError] = useState<Event | null>(null);
  const [reconnectCount, setReconnectCount] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closedByUser = useRef(false);

  // Stable refs for callbacks
  const onMessageRef = useRef(onMessage);
  const onOpenRef = useRef(onOpen);
  const onCloseRef = useRef(onClose);
  const onErrorRef = useRef(onError);
  const parseRef = useRef(parse);
  const serializeRef = useRef(serialize);
  onMessageRef.current = onMessage;
  onOpenRef.current = onOpen;
  onCloseRef.current = onClose;
  onErrorRef.current = onError;
  parseRef.current = parse;
  serializeRef.current = serialize;

  const closeSocketCleanly = useCallback((socket: WebSocket, code?: number, reason?: string) => {
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (socket.readyState === WebSocket.CONNECTING) {
      socket.onopen = () => {
        socket.onopen = null;
        socket.close(code, reason);
      };
      return;
    }
    socket.onopen = null;
    socket.close(code, reason);
  }, []);

  const cleanup = useCallback(() => {
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    if (wsRef.current) {
      const socket = wsRef.current;
      wsRef.current = null;
      closeSocketCleanly(socket);
    }
  }, [closeSocketCleanly]);

  const doConnect = useCallback(() => {
    const targetUrl = resolvedUrl ?? '';
    if (targetUrl.length === 0) { return; }

    cleanup();
    closedByUser.current = false;
    setStatus('connecting');
    setError(null);

    let attempt = 0;

    function open() {
      const ws = protocols ? new WebSocket(targetUrl, protocols) : new WebSocket(targetUrl);
      wsRef.current = ws;

      ws.onopen = (e) => {
        if (wsRef.current !== ws) {return;}
        attempt = 0;
        setReconnectCount(0);
        setStatus('connected');
        setError(null);
        onOpenRef.current?.(e);
      };

      ws.onmessage = (e: MessageEvent) => {
        if (wsRef.current !== ws) {return;}
        try {
          const data = parseRef.current(e.data as string) as TReceive;
          setLatest(data);
          setMessages((prev) => {
            const next = [...prev, data];
            return maxMessages > 0 && next.length > maxMessages ? next.slice(-maxMessages) : next;
          });
          onMessageRef.current?.(data);
        } catch {
          // Silently ignore parse errors for binary/non-JSON frames
        }
      };

      ws.onclose = (e) => {
        if (wsRef.current !== ws) {return;}
        wsRef.current = null;
        setStatus('disconnected');
        onCloseRef.current?.(e);

        if (closedByUser.current) { return; }

        // Reconnect on abnormal close
        if (reconnect && attempt < maxReconnects && e.code !== 1000) {
          attempt++;
          setReconnectCount(attempt);
          const delay = reconnectIntervalMs * Math.pow(2, attempt - 1);
          reconnectTimer.current = setTimeout(open, delay);
        }
      };

      ws.onerror = (e) => {
        if (wsRef.current !== ws) {return;}
        setStatus('error');
        setError(e);
        onErrorRef.current?.(e);
      };
    }

    open();
  }, [resolvedUrl, protocols, reconnect, maxReconnects, reconnectIntervalMs, maxMessages, cleanup]);

  const disconnect = useCallback((code?: number, reason?: string) => {
    closedByUser.current = true;
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    if (wsRef.current) {
      const socket = wsRef.current;
      wsRef.current = null;
      closeSocketCleanly(socket, code, reason);
    }
    setStatus('disconnected');
  }, [closeSocketCleanly]);

  const send = useCallback((data: TSend) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(serializeRef.current(data));
    }
  }, []);

  const sendRaw = useCallback((data: string | ArrayBufferLike | Blob) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(data);
    }
  }, []);

  const clear = useCallback(() => {
    setMessages([]);
    setLatest(undefined);
  }, []);

  // Auto-connect on mount / url change
  useEffect(() => {
    if (projectScopeError) {
      cleanup();
      setMessages([]);
      setLatest(undefined);
      setStatus('error');
      setError(new ErrorEvent('error', { message: 'Could not route the plugin WebSocket through the selected project.' }));
      return;
    }
    if (!resolvedUrl || !enabled) {
      cleanup();
      setStatus('disconnected');
      return;
    }

    setMessages([]);
    setLatest(undefined);
    doConnect();

    return () => {
      closedByUser.current = true;
      cleanup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedUrl, enabled, projectScopeError, cleanup]);

  return {
    send,
    sendRaw,
    messages,
    latest,
    status,
    isConnected: status === 'connected',
    error,
    connect: doConnect,
    disconnect,
    clear,
    reconnectCount,
  };
}

// ─── Helpers ───────────────────────────────────────────────────────

function defaultParse<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function defaultSerialize(data: unknown): string {
  return JSON.stringify(data);
}

/** Resolve relative paths and transparently add the active project service route. */
export function resolveProjectWsUrl(url: string, projectId?: string | null): string | null {
  const resolvedUrl = resolveWsUrl(url);
  if (!projectId) {return resolvedUrl;}
  try {
    const parsed = new URL(resolvedUrl);
    const legacyPluginPath = parsed.pathname.startsWith('/api/v1/ws/plugins/')
      ? parsed.pathname.slice('/api/v1/'.length)
      : undefined;
    const alreadyScopedPluginPath = /^\/api\/v1\/projects\/[^/]+\/rest\/(ws\/plugins\/.+)$/.exec(parsed.pathname)?.[1];
    const pluginPath = legacyPluginPath ?? alreadyScopedPluginPath;
    if (!pluginPath) {return resolvedUrl;}
    if (!isStudioGatewayWebSocket(parsed)) {return null;}
    parsed.pathname = projectServicePath(projectId, 'rest', pluginPath);
    return parsed.toString();
  } catch {
    return null;
  }
}

function isPluginWebSocketUrl(url: string): boolean {
  try {
    const path = new URL(resolveWsUrl(url)).pathname;
    return path.startsWith('/api/v1/ws/plugins/') || /^\/api\/v1\/projects\/[^/]+\/rest\/ws\/plugins\//.test(path);
  } catch {
    return false;
  }
}

function isStudioGatewayWebSocket(target: URL): boolean {
  if (typeof window === 'undefined') {return false;}
  const config = (window as unknown as Record<string, unknown>)['__KB_STUDIO_CONFIG__'] as Record<string, string> | undefined;
  let gateway: URL;
  try {
    gateway = new URL(config?.KB_API_BASE_URL ?? '/api/v1', window.location.origin);
  } catch {
    return false;
  }
  const expectedProtocol = gateway.protocol === 'https:' ? 'wss:' : 'ws:';
  return target.protocol === expectedProtocol && target.host === gateway.host;
}

/** Resolve relative paths to ws:// or wss:// using the configured API origin */
function resolveWsUrl(url: string): string {
  if (url.startsWith('ws://') || url.startsWith('wss://')) {
    return url;
  }
  const path = url.startsWith('/') ? url : `/${url}`;
  // Use configured API gateway origin when available, otherwise fall back to current origin
  if (typeof window !== 'undefined') {
    const cfg = (window as unknown as Record<string, unknown>)['__KB_STUDIO_CONFIG__'] as Record<string, string> | undefined;
    const base = cfg?.KB_API_BASE_URL;
    if (base) {
      try {
        const origin = new URL(base).origin;
        const proto = origin.startsWith('https') ? 'wss:' : 'ws:';
        return `${proto}//${new URL(origin).host}${path}`;
      } catch { /* fall through */ }
    }
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}
