import MarkdownIt from 'markdown-it';

import { assert, safeLink } from '../legal.ts';

export function renderMarkdown(body: string, scrollWideTables = false): string {
  const parser = new MarkdownIt({
    html: false,
    linkify: false,
    typographer: false,
  }).disable('image');
  parser.validateLink = safeLink;
  const tokens = parser.parse(body, {});
  const identifiers = new Set<string>();
  const nextSuffix = new Map<string, number>();
  let currentHeading = '';
  let tableNumber = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (scrollWideTables && token.type === 'table_open') {
      let tableEnd = index + 1;
      let columns = 0;
      let inHead = false;
      for (; tableEnd < tokens.length; tableEnd++) {
        const type = tokens[tableEnd].type;
        if (type === 'table_close') break;
        if (type === 'thead_open') inHead = true;
        if (type === 'thead_close') inHead = false;
        if (inHead && type === 'th_open') columns++;
      }
      if (tableEnd < tokens.length && columns >= 3) {
        token.meta = {
          ...token.meta,
          scrollTable: { heading: currentHeading, number: ++tableNumber },
        };
        tokens[tableEnd].meta = {
          ...tokens[tableEnd].meta,
          scrollTableEnd: true,
        };
      }
    }
    if (token.type !== 'heading_open') continue;
    assert(token.tag !== 'h1', 'Policy body headings must start at H2');
    const title = tokens[index + 1]?.content ?? 'section';
    const stem = `section-${
      title
        .normalize('NFKD')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'heading'
    }`;
    let id = stem;
    let suffix = nextSuffix.get(stem) ?? 2;
    while (identifiers.has(id)) id = `${stem}-${suffix++}`;
    nextSuffix.set(stem, suffix);
    identifiers.add(id);
    token.attrSet('id', id);
    currentHeading = id;
  }
  parser.renderer.rules.table_open = (
    entries,
    index,
    options,
    _env,
    renderer,
  ) => {
    const marker = entries[index].meta?.scrollTable as
      | { heading: string; number: number }
      | undefined;
    const table = renderer.renderToken(entries, index, options);
    if (!marker) return table;
    const hint = `legal-scroll-hint-${marker.number}`;
    const name = marker.heading
      ? `aria-labelledby="${marker.heading}"`
      : 'aria-label="Policy table"';
    return `<div class="legal-table-outer"><p data-markdown="exclude" class="legal-table-hint" id="${hint}">Scroll horizontally if needed to see all columns</p><div class="legal-table-scroll" role="region" tabindex="0" ${name} aria-describedby="${hint}">${table}`;
  };
  parser.renderer.rules.table_close = (
    entries,
    index,
    options,
    _env,
    renderer,
  ) => {
    const table = renderer.renderToken(entries, index, options);
    return entries[index].meta?.scrollTableEnd
      ? `${table}</div><div class="legal-table-rail" aria-hidden="true"><span>↔</span></div></div>`
      : table;
  };
  return parser.renderer.render(tokens, parser.options, {});
}
