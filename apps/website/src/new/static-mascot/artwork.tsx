import { renderToStaticMarkup } from 'react-dom/server';

import { IconGithub } from '@stagewise/ui/icons/nucleo/social-media/IconGithub.tsx';
import { IconDiscord } from '@stagewise/ui/icons/provider/IconDiscord.tsx';
import { IconSlack } from '@stagewise/ui/icons/provider/IconSlack.tsx';

/** Build-only vector connector icons; textured mascot stills use the GPU renderer. */
export function renderStaticMascots() {
  return {
    github: renderToStaticMarkup(<IconGithub />),
    discord: renderToStaticMarkup(<IconDiscord />),
    slack: renderToStaticMarkup(<IconSlack />),
  };
}
