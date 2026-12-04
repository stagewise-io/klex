import { createHash } from 'node:crypto';

import { parse } from 'parse5';

/** Externalize large static SVG bodies outside the hydrated islands. */
class StaticArtwork {
  extract(html) {
    const document = parse(html, { sourceCodeLocationInfo: true });
    const replacements = [];
    const assets = [];
    const visit = (node, hydrated = false) => {
      const className =
        node.attrs?.find((attr) => attr.name === 'class')?.value ?? '';
      // `mountIsland` hydrates every `.new-<name>-mount`, so its markup must stay
      // byte-for-byte what React rendered.
      const inHydratedIsland =
        hydrated || /(?:^|\s)new-[\w-]+-mount(?:\s|$)/.test(className);
      if (
        node.tagName === 'svg' &&
        !inHydratedIsland &&
        node.sourceCodeLocation
      ) {
        const location = node.sourceCodeLocation;
        const start = location.startTag.endOffset;
        const end = location.endTag.startOffset;
        const body = html
          .slice(start, end)
          .replace(/\sdata-pupil(?=[\s/>])/g, ' data-pupil=""');
        if (body.length > 128) {
          const id = 'artwork';
          const svg = `<svg xmlns="http://www.w3.org/2000/svg"><g id="${id}">${body}</g></svg>`;
          const hash = createHash('sha256')
            .update(svg)
            .digest('hex')
            .slice(0, 16);
          const path = `assets/artwork-static-${hash}.svg`;
          assets.push({ path, body: svg });
          replacements.push({ start, end, reference: `/${path}#${id}` });
          return;
        }
      }
      for (const child of node.childNodes ?? []) visit(child, inHydratedIsland);
    };
    visit(document);
    for (const replacement of replacements.toSorted(
      (a, b) => b.start - a.start,
    ))
      html = `${html.slice(0, replacement.start)}<use href="${replacement.reference}" />${html.slice(replacement.end)}`;
    return { html, assets };
  }
}

export const createStaticArtwork = () => new StaticArtwork();
