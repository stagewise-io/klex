import { useEffect, useRef, useState } from 'react';

import { type Message, t } from '@/i18n';

import { usePlayback } from '../../playback';

type Kind = 'person' | 'decision' | 'project' | 'skill' | 'tool' | 'dot';
type Node = {
  id: string;
  kind: Kind;
  label?: Message;
  /** Position as a fraction of the graph layer. */
  x: number;
  y: number;
  /** Hidden on narrow screens to keep labels from colliding. */
  minor?: boolean;
};

// Illustrative memory of a fictional company. The left fifth of the layer sits
// behind the comparison table, the right edge bleeds past the content column.
const nodes: Node[] = [
  {
    id: 'kristine',
    kind: 'person',
    label: 'Kristine · approves offers',
    x: 0.4,
    y: 0.27,
  },
  {
    id: 'jonathan',
    kind: 'person',
    label: 'Jonathan · owns the API',
    x: 0.7,
    y: 0.2,
  },
  {
    id: 'lea',
    kind: 'person',
    label: 'Lea · away until the 12th',
    x: 0.08,
    y: 0.42,
  },
  {
    id: 'tom',
    kind: 'person',
    label: 'Tom at Acme · prefers calls',
    x: 0.9,
    y: 0.9,
    minor: true,
  },
  {
    id: 'hire',
    kind: 'project',
    label: 'Backend hire · 3 finalists',
    x: 0.48,
    y: 0.66,
  },
  {
    id: 'launch',
    kind: 'project',
    label: 'Spring launch · moved to May 12',
    x: 0.66,
    y: 0.5,
  },
  {
    id: 'billing',
    kind: 'project',
    label: 'Billing v2 migration',
    x: 0.86,
    y: 0.34,
  },
  {
    id: 'offer',
    kind: 'decision',
    label: 'Offers above band need Kristine',
    x: 0.17,
    y: 0.16,
  },
  {
    id: 'takehome',
    kind: 'decision',
    label: 'Take-home tasks: two hours max',
    x: 0.22,
    y: 0.58,
  },
  {
    id: 'friday',
    kind: 'decision',
    label: 'No deploys on Fridays',
    x: 0.95,
    y: 0.43,
    minor: true,
  },
  {
    id: 'eu',
    kind: 'decision',
    label: 'EU data stays in Frankfurt',
    x: 0.98,
    y: 0.7,
    minor: true,
  },
  {
    id: 'followup',
    kind: 'skill',
    label: 'Reply to candidates within 24 h',
    x: 0.3,
    y: 0.86,
  },
  {
    id: 'report',
    kind: 'skill',
    label: 'Launch report · Mondays 9:00',
    x: 0.7,
    y: 0.78,
  },
  {
    id: 'notes',
    kind: 'skill',
    label: 'Release notes from merged PRs',
    x: 0.97,
    y: 0.17,
    minor: true,
  },
  { id: 'slack', kind: 'tool', label: 'Slack #hiring', x: 0.56, y: 0.06 },
  { id: 'github', kind: 'tool', label: 'GitHub', x: 0.82, y: 0.06 },
  { id: 'linear', kind: 'tool', label: 'Linear', x: 0.8, y: 0.62 },
  { id: 'gmail', kind: 'tool', label: 'Gmail', x: 0.12, y: 0.78, minor: true },
  {
    id: 'notion',
    kind: 'tool',
    label: 'Notion · launch brief',
    x: 0.54,
    y: 0.86,
    minor: true,
  },
  { id: 'd1', kind: 'dot', x: 0.3, y: 0.36 },
  { id: 'd2', kind: 'dot', x: 0.58, y: 0.32 },
  { id: 'd3', kind: 'dot', x: 0.76, y: 0.4 },
  { id: 'd4', kind: 'dot', x: 0.6, y: 0.72 },
  { id: 'd5', kind: 'dot', x: 0.9, y: 0.27 },
  { id: 'd6', kind: 'dot', x: 0.4, y: 0.48 },
  { id: 'd7', kind: 'dot', x: 0.84, y: 0.82 },
  { id: 'd8', kind: 'dot', x: 0.04, y: 0.66 },
];

const edges: [string, string][] = [
  ['kristine', 'offer'],
  ['kristine', 'hire'],
  ['kristine', 'takehome'],
  ['kristine', 'slack'],
  ['kristine', 'lea'],
  ['kristine', 'd1'],
  ['kristine', 'd6'],
  ['hire', 'takehome'],
  ['hire', 'followup'],
  ['hire', 'gmail'],
  ['hire', 'slack'],
  ['hire', 'd4'],
  ['followup', 'gmail'],
  ['lea', 'd8'],
  ['gmail', 'd8'],
  ['jonathan', 'github'],
  ['jonathan', 'billing'],
  ['jonathan', 'launch'],
  ['jonathan', 'd2'],
  ['jonathan', 'd5'],
  ['notes', 'github'],
  ['notes', 'd5'],
  ['launch', 'report'],
  ['launch', 'notion'],
  ['launch', 'billing'],
  ['launch', 'linear'],
  ['launch', 'd2'],
  ['launch', 'd3'],
  ['launch', 'd4'],
  ['billing', 'eu'],
  ['billing', 'friday'],
  ['linear', 'friday'],
  ['linear', 'd3'],
  ['report', 'slack'],
  ['report', 'd7'],
  ['tom', 'd7'],
  ['tom', 'eu'],
  ['d1', 'offer'],
  ['d6', 'd2'],
];

const index = new Map(nodes.map((node, i) => [node.id, i]));
const degree = nodes.map(
  ({ id }) => edges.filter((edge) => edge.includes(id)).length,
);

function Shape({ kind, size }: { kind: Kind; size: number }) {
  if (kind === 'dot') return <circle r={1.5} />;
  if (kind === 'person') return <circle r={size} />;
  if (kind === 'project')
    return (
      <>
        <circle r={size + 2.5} className="memory-graph-ring" />
        <circle r={size - 1} />
      </>
    );
  if (kind === 'decision')
    return (
      <rect
        x={-size}
        y={-size}
        width={size * 2}
        height={size * 2}
        transform="rotate(45)"
      />
    );
  if (kind === 'skill')
    return (
      <path
        d={`M0 ${-size * 1.2}L${size * 1.1} ${size * 0.8}H${-size * 1.1}Z`}
      />
    );
  return (
    <rect x={-size} y={-size} width={size * 2} height={size * 2} rx={1.5} />
  );
}

/** Labels behind the table point left, under it; labels at the edge point inward. */
function anchorsEnd(x: number, wide: boolean) {
  return wide ? x < 0.36 || x > 0.85 : x > 0.6;
}

const DRIFT_FRAME = 1000 / 30;
const PULSE_EVERY = 3200;
const PULSE_LENGTH = 1500;

export function MemoryGraph() {
  const { host, active } = usePlayback(0.05);
  const svg = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ width: 720, height: 640 });
  const [wide, setWide] = useState(true);

  useEffect(() => {
    const query = matchMedia('(min-width: 961px)');
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize((previous) =>
        Math.abs(previous.width - width) < 1 &&
        Math.abs(previous.height - height) < 1
          ? previous
          : { width, height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [host]);

  useEffect(() => {
    const root = svg.current;
    if (!active || !root) return;
    const groups = [...root.querySelectorAll<SVGGElement>('[data-node]')];
    const lines = [...root.querySelectorAll<SVGLineElement>('[data-edge]')];
    const pulse = root.querySelector<SVGCircleElement>('.memory-graph-pulse');
    const base = nodes.map(({ x, y }) => [x * size.width, y * size.height]);
    const motion = nodes.map((_, i) => ({
      amplitude: 3 + ((i * 7) % 5),
      speed: (Math.PI * 2) / (14000 + ((i * 2333) % 9000)),
      phase: i * 1.7,
    }));
    const position = base.map((point) => [...point]);
    let frame = 0;
    let last = 0;
    let lit: SVGGElement | undefined;
    let current = -1;
    const start = performance.now();

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < DRIFT_FRAME) return;
      last = now;
      const time = now - start;
      for (let i = 0; i < nodes.length; i++) {
        const { amplitude, speed, phase } = motion[i];
        position[i][0] =
          base[i][0] + Math.sin(time * speed + phase) * amplitude;
        position[i][1] =
          base[i][1] + Math.cos(time * speed * 0.8 + phase) * amplitude;
        groups[i].setAttribute(
          'transform',
          `translate(${position[i][0].toFixed(1)} ${position[i][1].toFixed(1)})`,
        );
      }
      for (let i = 0; i < edges.length; i++) {
        const from = position[index.get(edges[i][0]) ?? 0];
        const to = position[index.get(edges[i][1]) ?? 0];
        const line = lines[i];
        line.setAttribute('x1', from[0].toFixed(1));
        line.setAttribute('y1', from[1].toFixed(1));
        line.setAttribute('x2', to[0].toFixed(1));
        line.setAttribute('y2', to[1].toFixed(1));
      }
      if (!pulse) return;
      const cycle = Math.floor(time / PULSE_EVERY);
      const progress = (time % PULSE_EVERY) / PULSE_LENGTH;
      // Walk edges in a fixed scattered order so pulses never repeat in place.
      const edge = (cycle * 7) % edges.length;
      if (edge !== current) {
        current = edge;
        lit?.removeAttribute('data-lit');
        lit = undefined;
      }
      if (progress > 1) {
        pulse.setAttribute('opacity', '0');
        return;
      }
      const [fromId, toId] = edges[edge];
      const from = position[index.get(fromId) ?? 0];
      const to = position[index.get(toId) ?? 0];
      const eased = 1 - (1 - progress) ** 3;
      pulse.setAttribute(
        'cx',
        (from[0] + (to[0] - from[0]) * eased).toFixed(1),
      );
      pulse.setAttribute(
        'cy',
        (from[1] + (to[1] - from[1]) * eased).toFixed(1),
      );
      pulse.setAttribute('opacity', String(Math.sin(progress * Math.PI)));
      if (progress > 0.85 && !lit) {
        lit = groups[index.get(toId) ?? 0];
        lit.setAttribute('data-lit', '');
      }
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      lit?.removeAttribute('data-lit');
      pulse?.setAttribute('opacity', '0');
    };
  }, [active, size]);

  return (
    <div ref={host} className="memory-graph" aria-hidden="true">
      <svg
        ref={svg}
        aria-hidden="true"
        width={size.width}
        height={size.height}
        viewBox={`0 0 ${size.width} ${size.height}`}
      >
        <g className="memory-graph-edges">
          {edges.map(([from, to]) => {
            const a = nodes[index.get(from) ?? 0];
            const b = nodes[index.get(to) ?? 0];
            return (
              <line
                key={`${from}-${to}`}
                data-edge=""
                x1={a.x * size.width}
                y1={a.y * size.height}
                x2={b.x * size.width}
                y2={b.y * size.height}
              />
            );
          })}
        </g>
        <circle className="memory-graph-pulse" r={3} opacity={0} />
        {nodes.map((node, i) => (
          <g
            key={node.id}
            data-node=""
            data-kind={node.kind}
            data-minor={node.minor || undefined}
            transform={`translate(${node.x * size.width} ${node.y * size.height})`}
          >
            <Shape kind={node.kind} size={2.5 + Math.min(degree[i], 7) * 0.4} />
            {node.label && (
              <text
                x={anchorsEnd(node.x, wide) ? -11 : 11}
                y={4}
                textAnchor={anchorsEnd(node.x, wide) ? 'end' : undefined}
              >
                {t(node.label)}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}
