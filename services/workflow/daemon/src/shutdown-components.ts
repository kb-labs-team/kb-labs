interface WorkflowShutdownComponents {
  closeAdmission(): Promise<void>;
  stopCron(): Promise<void>;
  stopWorker(): Promise<void>;
  drainHttp(): Promise<void>;
  /** Resolves only after accepted work has actually settled. */
  drainWorker(): Promise<void>;
  closeServer(): Promise<void>;
  disposeEngine(): Promise<void>;
  releaseLiveness(): Promise<void>;
  onTimeout?(): void;
}

/**
 * Close ingress, then join all admitted producers and worker work. A deadline
 * reports failure but never permits disposal while work is still live.
 * Process supervisors may enforce a separate hard termination deadline.
 */
export async function shutdownWorkflowComponents(components: WorkflowShutdownComponents): Promise<void> {
  const errors: unknown[] = [];
  let timedOut = false;
  const timeoutMs = parseInt(process.env.WORKFLOW_SHUTDOWN_TIMEOUT_MS || "120000", 10);
  const timeout = setTimeout(() => {
    timedOut = true;
    components.onTimeout?.();
  }, timeoutMs);
  const attempt = async (operation: () => Promise<void>): Promise<void> => {
    try {
      await operation();
    } catch (error) {
      errors.push(error);
    }
  };

  try {
    await components.closeAdmission();
    // Start all shutdown paths before waiting for any one of them.
    await Promise.all([
      attempt(() => components.stopCron()),
      attempt(() => components.stopWorker()),
      components.drainHttp(),
    ]);
    await components.drainWorker();
    await components.closeServer();
    // dispose also joins registered retry timers and their callbacks.
    await attempt(() => components.disposeEngine());
    await attempt(() => components.releaseLiveness());
    if (timedOut && errors.length === 0) {
      errors.push(new Error("Workflow daemon shutdown timed out while work was pending"));
    }
    if (errors.length === 1) { throw errors[0]; }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Workflow daemon shutdown failed");
    }
  } finally {
    clearTimeout(timeout);
  }
}
