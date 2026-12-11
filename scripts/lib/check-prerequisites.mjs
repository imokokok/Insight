// Build-artifact prerequisites for the parallel check runner.
//
// Declare producer/consumer edges in package.json so the scheduler can run
// artifact producers before checks that read their output.

/**
 * Return the prerequisites that must finish before `requested` may start, in a
 * depth-first order (dependencies of dependencies first). Prerequisites that are
 * already requested are skipped; a cycle is an error rather than a silent drop.
 */
export function resolvePrerequisiteOrder(requested, graph) {
  const order = [];
  const planned = new Set(requested);
  const stack = new Set();

  const visit = (name) => {
    if (stack.has(name)) {
      throw new Error(`Cyclic check prerequisite involving ${name}`);
    }
    stack.add(name);
    for (const prerequisite of graph[name] ?? []) {
      if (planned.has(prerequisite)) continue;
      visit(prerequisite);
      planned.add(prerequisite);
      order.push(prerequisite);
    }
    stack.delete(name);
  };

  for (const name of requested) visit(name);
  return order;
}
