/**
 * Global registry for tracking critical background tasks (like embeddings, SDM writes, or the unload that follows an
 * answer). Ensures they complete gracefully during server shutdown, within a bound. Logging goes to stderr: stdout is the
 * MCP JSON-RPC stream.
 */
function log(msg: string) {
  console.error(`[Prism Lifecycle] ${msg}`);
}

export const BackgroundTaskRegistry = {
  tasks: new Set<Promise<any>>(),

  register<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    task.finally(() => this.tasks.delete(task)).catch(() => {});
    return task;
  },

  async awaitAll(timeoutMs = 5000): Promise<void> {
    if (this.tasks.size === 0) return;
    
    log(`Waiting for ${this.tasks.size} background tasks to complete...`);
    
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Timeout waiting for tasks")), timeoutMs);
    });
    
    try {
      await Promise.race([
        Promise.allSettled(Array.from(this.tasks)),
        timeout
      ]);
      log("Background tasks completed.");
    } catch (e: any) {
      log(`Background tasks shutdown warning: ${e.message || e}`);
    }
  }
};

