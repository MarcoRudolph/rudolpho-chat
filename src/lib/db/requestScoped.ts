/**
 * Returns a getter that keeps one instance per request scope and never shares an instance
 * between scopes. Without a scope (plain Node: `next dev`, scripts, the Telegram worker)
 * it keeps a single process-wide instance.
 *
 * `getScope` must return an object that is unique to the current request, or null. Scoped
 * instances are held weakly, so they are released together with their request.
 */
export function createRequestScoped<T>(getScope: () => object | null, create: () => T): () => T {
  const byScope = new WeakMap<object, { value: T }>();
  let processWide: { value: T } | null = null;

  return () => {
    const scope = getScope();
    if (scope === null) {
      processWide ??= { value: create() };
      return processWide.value;
    }
    let entry = byScope.get(scope);
    if (!entry) {
      entry = { value: create() };
      byScope.set(scope, entry);
    }
    return entry.value;
  };
}
