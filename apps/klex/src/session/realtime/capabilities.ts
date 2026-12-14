import type { ToolSnapshot } from '@/tool-provider/tool-provider';

const MAX_CAPABILITY_CHARS = 2_000;

/**
 * Names what the default agent can reach right now, so the voice model does
 * not infer its reach from prompt examples. Built from the live tool
 * snapshot; namespaces collapse to a tool count when the list runs long.
 */
export function describeVoiceCapabilities(snapshot: ToolSnapshot): string {
  // Sorted so identical tool sets render byte-identically for prompt caching.
  const namespaces = snapshot.namespaces
    .filter(({ capabilities }) => capabilities.length > 0)
    .map(({ name, capabilities }) => ({
      name,
      tools: capabilities.map(({ name }) => name).toSorted(),
    }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const collapsed = new Set<string>();
  const render = () =>
    `Connected now: ${
      namespaces
        .map(({ name, tools }) =>
          collapsed.has(name)
            ? `${name} (${tools.length} tools)`
            : `${name} (${tools.join(', ')})`,
        )
        .join('; ') || 'no external tools'
    }; plus JavaScript, memory.`;
  const bySize = namespaces.toSorted((a, b) => b.tools.length - a.tools.length);
  let text = render();
  for (const { name } of bySize) {
    if (text.length <= MAX_CAPABILITY_CHARS) break;
    collapsed.add(name);
    text = render();
  }
  return text;
}
