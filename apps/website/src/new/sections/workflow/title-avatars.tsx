import './title-avatars.css';

import artwork from 'virtual:klex-static-mascots';

export const workflowTitleMarkup = (title: string) =>
  title.replace(
    /\b(Monica|Kristine|Jonathan|Jeff)\b/g,
    (name) =>
      `<span class="new-workflow-bot-name"><span class="new-workflow-title-avatar" data-bot="${name.toLowerCase()}" aria-hidden="true"></span>${name}</span>`,
  );

export function mountWorkflowTitleAvatars(navigation: HTMLElement) {
  const avatars = Array.from(
    navigation.querySelectorAll<HTMLElement>('.new-workflow-title-avatar'),
  ).map((host) => {
    const image = document.createElement('img');
    image.src = artwork[host.dataset.bot ?? ''].src;
    image.alt = '';
    image.style.cssText = 'display:block;width:100%;height:100%';
    host.replaceChildren(image);
    return () => image.remove();
  });
  return () => {
    for (const dispose of avatars) dispose();
  };
}
