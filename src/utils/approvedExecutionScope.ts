/** Marks code that runs inside a host-approved task execution. A separate leaf
 * module so settings code can ask without importing the host-task machinery. */
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<true>();
export const runInApprovedExecution = <T>(action: () => T): T => scope.run(true, action);
export const inApprovedExecution = (): boolean => scope.getStore() === true;
