/** SKILL.md front matter written in different YAML ways, and the one-line description each must load as. */

export const FULL_DESCRIPTION =
  'Extract text and tables from PDF files. Use when the user mentions PDFs.';
const SHORT = 'Extract text and tables from PDF files.';
const WITH_COLON =
  'Extract text and tables from PDF files. Use when: the user mentions PDFs.';
const TWO_LINES =
  '  Extract text and tables from PDF files.\n  Use when the user mentions PDFs.';
const ONE_LINE = `description: ${FULL_DESCRIPTION}`;

export interface DescriptionCase {
  /** Skill name and folder name. */
  id: string;
  /** Front matter lines after `name:`. */
  front: string;
  /** The description the skill must load with. */
  description: string;
  crlf?: boolean;
}

export const DESCRIPTION_CASES: DescriptionCase[] = [
  {
    id: 'a1-folded',
    front: `description: >\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a2-literal',
    front: `description: |\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a3-folded-strip',
    front: `description: >-\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a4-literal-strip',
    front: `description: |-\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a5-folded-keep',
    front: `description: >+\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a6-literal-keep',
    front: `description: |+\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a7-indent-indicator',
    front: `description: >2\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a8-marker-comment',
    front: `description: > # shown to the model\n${TWO_LINES}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'a9-folded-colon',
    front:
      'description: >\n  Extract text and tables from PDF files.\n  Use when: the user mentions PDFs.',
    description: WITH_COLON,
  },
  {
    id: 'b1-plain-wrapped',
    front:
      'description: Extract text and tables from PDF files.\n  Use when the user mentions PDFs.',
    description: FULL_DESCRIPTION,
  },
  {
    id: 'b2-yaml-library-output',
    front:
      'description: Extract text and tables from PDF files, fill PDF forms, merge and\n' +
      '  split documents. Use when the user mentions PDFs, forms, or document\n' +
      '  extraction.',
    description:
      'Extract text and tables from PDF files, fill PDF forms, merge and split documents. ' +
      'Use when the user mentions PDFs, forms, or document extraction.',
  },
  {
    id: 'b3-plain-three-lines',
    front: 'description: Extract text\n  and tables\n  from PDF files.',
    description: SHORT,
  },
  {
    id: 'b4-value-on-next-line',
    front: `description:\n  ${FULL_DESCRIPTION}`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'c1-double-quoted-wrapped',
    front:
      'description: "Extract text and tables from PDF files.\n  Use when the user mentions PDFs."',
    description: FULL_DESCRIPTION,
  },
  {
    id: 'c2-single-quoted-wrapped',
    front:
      "description: 'Extract text and tables from PDF files.\n  Use when the user mentions PDFs.'",
    description: FULL_DESCRIPTION,
  },
  {
    id: 'c3-double-quoted-comment',
    front: `description: "${SHORT}" # keep short`,
    description: SHORT,
  },
  {
    id: 'c4-single-quoted-comment',
    front: `description: '${SHORT}' # keep short`,
    description: SHORT,
  },
  {
    id: 'c5-yaml-only-escape',
    front: 'description: "Extract text from PDF files, \\x41 to Z."',
    description: 'Extract text from PDF files, A to Z.',
  },
  {
    id: 'd1-continuation-quote',
    front:
      'description: >\n  Extract text and tables from PDF files.\n  Note: "PDF" files only.',
    description:
      'Extract text and tables from PDF files. Note: "PDF" files only.',
  },
  {
    id: 'd2-continuation-description',
    front:
      'description: |\n  Extract text and tables from PDF files.\n  description: lines are copied as-is.',
    description:
      'Extract text and tables from PDF files. description: lines are copied as-is.',
  },
  {
    id: 'e1-nested-description',
    front: `${ONE_LINE}\nmetadata:\n  author: team-docs\n  description: internal tooling package`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'e2-nested-name',
    front: `${ONE_LINE}\nmetadata:\n  name: PDF Tools`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'e3-other-field-comment',
    front: `${ONE_LINE}\nlicense: "Apache-2.0" # see LICENSE`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'e4-nested-quoted-comment',
    front: `${ONE_LINE}\nmetadata:\n  version: "1.2" # bump on release`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'e5-other-field-multiline',
    front: `${ONE_LINE}\ncompatibility: >\n  Needs: "poppler" installed.`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'f1-plain-comment',
    front: `description: ${SHORT} # TODO mention OCR`,
    description: `${SHORT} # TODO mention OCR`,
  },
  {
    id: 'f2-anchor',
    front: `description: &d ${SHORT}`,
    description: `&d ${SHORT}`,
  },
  {
    id: 'f3-quoted-key',
    front: `"description": ${SHORT}`,
    description: SHORT,
  },
  { id: 'g1-control-plain', front: ONE_LINE, description: FULL_DESCRIPTION },
  {
    id: 'g2-control-double',
    front: `description: "${FULL_DESCRIPTION}"`,
    description: FULL_DESCRIPTION,
  },
  {
    id: 'g3-control-single',
    front:
      "description: 'Extract text and tables from PDF files. It''s for PDFs.'",
    description: "Extract text and tables from PDF files. It's for PDFs.",
  },
  {
    id: 'g4-control-crlf',
    front: ONE_LINE,
    description: FULL_DESCRIPTION,
    crlf: true,
  },
  {
    id: 'g5-colon-one-line',
    front: `description: ${WITH_COLON}`,
    description: WITH_COLON,
  },
];

export function descriptionCaseFile(c: DescriptionCase): string {
  const text = `---\nname: ${c.id}\n${c.front}\n---\n\n# PDF tools\n\nUse pdftotext for text.\n`;
  return c.crlf ? text.replaceAll('\n', '\r\n') : text;
}
