import {
  BODY_SHAPES,
  type BodyShape,
  type KlexProps,
  klexMaterialProps,
} from '@klex/mascot';

import { FAMILY_SHAPES } from '../mascot/presets';
import {
  capabilityShapes,
  collaborationShapes,
  jonathanLook,
} from '../shared/mascot-shapes';

/** The brand-blue Klex used where no team member is meant. */
export const klexLook = {
  ...klexMaterialProps('brushed'),
  color: '#2559fe',
  shape: BODY_SHAPES[0],
  movementMode: 'fly',
} as const;

const catShape = {
  ...collaborationShapes.listener,
  id: 'hero-cat',
  name: 'Cat',
  outline: [
    [30, 65],
    [23, 42],
    [28, 18],
    [44, 16],
    [58, 32],
    [80, 35],
    [102, 32],
    [116, 16],
    [132, 18],
    [137, 42],
    [130, 65],
    [133, 101],
    [116, 121],
    [95, 128],
    [65, 128],
    [44, 121],
    [27, 101],
  ],
} satisfies BodyShape;

export type BotLook = Pick<
  KlexProps,
  'color' | 'shape' | 'movementMode' | 'appearance' | 'material' | 'inflate'
> & { color: string; shape: BodyShape };

/** Stable character materials, shared by live scenes and generated stills. */
export const heroLooks: Record<string, BotLook> = {
  jonathan: {
    ...jonathanLook,
    ...klexMaterialProps('teddy'),
    color: '#d6b28c',
    movementMode: 'fly',
  },
  kristine: {
    ...klexMaterialProps('long-pile'),
    color: '#f5bfd3',
    shape: catShape,
  },
  monica: {
    ...klexMaterialProps('sackcloth'),
    color: '#c8e7a7',
    shape: capabilityShapes.Momo,
  },
  jeff: {
    ...klexMaterialProps('waffle'),
    color: '#fdfdfc',
    shape: capabilityShapes.Harry,
  },
};

export const harryLook = {
  ...klexMaterialProps('velour'),
  color: '#a5caff',
  shape: {
    ...FAMILY_SHAPES.box,
    puffiness: 0.75,
    edgeProfile: 'pillow',
  },
} satisfies BotLook;

/** The customers' own bots, quoted in the hero's testimonials. */
export const testimonialLooks = {
  'hugging-sox': {
    ...klexMaterialProps('teddy'),
    color: '#e7b98f',
    shape: collaborationShapes.listener,
  },
  'miss-minevas': {
    ...klexMaterialProps('sackcloth'),
    color: '#c8e7a7',
    shape: BODY_SHAPES[1],
  },
  kontori: {
    ...klexMaterialProps('waffle'),
    color: '#ffbdd7',
    shape: collaborationShapes.antenna,
  },
  rebulk: heroLooks.kristine,
  stagewise: klexLook,
} satisfies typeof heroLooks;

/** Names consumed by static avatars and progressive animation placeholders. */
export const staticMascotLooks: Record<string, BotLook> = {
  ...heroLooks,
  harry: harryLook,
  ...Object.fromEntries(
    Object.entries(heroLooks).map(([name, look]) => [`slack-${name}`, look]),
  ),
  ...Object.fromEntries(
    Object.entries(testimonialLooks).map(([name, look]) => [
      `testimonial-${name}`,
      look,
    ]),
  ),
  brand: klexLook,
};
