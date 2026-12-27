import { registerHooks } from 'node:module';

/**
 * Redirect one bare module specifier to a local stub file for the current test
 * process. Node's `--test` runner runs each test file in its own process, so the
 * hook never leaks into other suites.
 */
export function stubModule(specifier: string, stubUrl: string): void {
  registerHooks({
    resolve(nextSpecifier, context, nextResolve) {
      if (nextSpecifier === specifier) return { url: stubUrl, shortCircuit: true };
      return nextResolve(nextSpecifier, context);
    },
  });
}
