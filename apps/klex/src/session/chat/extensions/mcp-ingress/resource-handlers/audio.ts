import {
  buildResourceAttrs,
  type ContextDataContent,
  isAudioMime,
  MAX_RESOURCE_TEXT_CHARS,
  type ResourceHandler,
  type ResourceSnapshot,
  renderFullContent,
  truncate,
} from './helpers';

export const audioHandler: ResourceHandler = {
  matches: isAudioMime,
  diff(_, snapshot) {
    return {
      kind: 'full',
      reason: 'significant-change',
      content: formatAudioContent(snapshot),
    };
  },
  formatInitialContent: formatAudioContent,
  render(data) {
    return renderFullContent(
      buildResourceAttrs(data),
      data.diff.content,
      data.isInitial,
    );
  },
};

function formatAudioContent(snapshot: ResourceSnapshot): ContextDataContent[] {
  const blocks: ContextDataContent[] = [];
  for (const c of snapshot.contents.contents) {
    if ('blob' in c && c.blob) {
      blocks.push({
        type: 'audio',
        mimeType: c.mimeType ?? snapshot.mimeType ?? 'audio/wav',
        data: c.blob,
      });
    } else if ('text' in c && c.text) {
      blocks.push({
        type: 'text',
        text: truncate(c.text, MAX_RESOURCE_TEXT_CHARS),
      });
    }
  }
  return blocks;
}
