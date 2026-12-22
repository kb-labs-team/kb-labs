/**
 * useAsyncAction — unified async mutation wrapper with double-submit guard,
 * standardized error extraction, and consistent toast/inline feedback.
 */

import * as React from 'react';
import { formatErrorMessage } from '../utils/formatters';
import { UIMessage } from './useUiMessage';

export type AsyncActionErrorMode = 'toast' | 'inline' | 'both' | 'silent';

export interface UseAsyncActionOptions<TArgs extends unknown[], TResult> {
  successMessage?: string | ((result: TResult, ...args: TArgs) => string | null | undefined);
  errorMessage?: string | ((error: unknown, ...args: TArgs) => string);
  /** How errors are surfaced: `toast` (default), `inline`, `both`, or `silent`. */
  errorMode?: AsyncActionErrorMode;
  fallbackError?: string;
  onSuccess?: (result: TResult, ...args: TArgs) => void | Promise<void>;
  onError?: (error: unknown, ...args: TArgs) => void;
}

export interface UseAsyncActionReturn<TArgs extends unknown[], TResult> {
  run: (...args: TArgs) => Promise<TResult | undefined>;
  isPending: boolean;
  error: string | null;
  clearError: () => void;
}

export function useAsyncAction<TArgs extends unknown[], TResult = void>(
  action: (...args: TArgs) => Promise<TResult>,
  options: UseAsyncActionOptions<TArgs, TResult> = {},
): UseAsyncActionReturn<TArgs, TResult> {
  const [isPending, setIsPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const inFlightRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const actionRef = React.useRef(action);
  const optionsRef = React.useRef(options);

  actionRef.current = action;
  optionsRef.current = options;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearError = React.useCallback(() => {
    setError(null);
  }, []);

  const run = React.useCallback(async (...args: TArgs): Promise<TResult | undefined> => {
    if (inFlightRef.current) {
      return undefined;
    }
    inFlightRef.current = true;
    if (mountedRef.current) {
      setIsPending(true);
      setError(null);
    }

    try {
      const result = await actionRef.current(...args);
      const opts = optionsRef.current;
      const resolvedSuccess = typeof opts.successMessage === 'function'
        ? opts.successMessage(result, ...args)
        : opts.successMessage;
      if (resolvedSuccess && resolvedSuccess.trim()) {
        void UIMessage.success(resolvedSuccess);
      }
      if (opts.onSuccess) {
        await opts.onSuccess(result, ...args);
      }
      return result;
    } catch (err) {
      const opts = optionsRef.current;
      const message = typeof opts.errorMessage === 'function'
        ? opts.errorMessage(err, ...args)
        : (opts.errorMessage ?? formatErrorMessage(err, opts.fallbackError));
      const mode = opts.errorMode ?? 'toast';
      if (mountedRef.current && mode !== 'silent') {
        setError(message);
      }
      if (mode === 'toast' || mode === 'both') {
        void UIMessage.error(message);
      }
      opts.onError?.(err, ...args);
      return undefined;
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setIsPending(false);
      }
    }
  }, []);

  return { run, isPending, error, clearError };
}
