import { measureSandboxOutput } from '@/session/chat/utils/project-sandbox-media';
import { assertJsonValue, type JsonValue } from '@/tool-provider';

import { SerializationError } from './serialization';

export interface OutputLimits {
  /** Console and returned JSON text, without attached image payloads. */
  maximumOutputBytes: number;
  /** Base64 payloads attached to the result as native images. */
  maximumImageBytes: number;
}

/**
 * Collects one execution's emissions and enforces the output limits on their
 * normalized aggregate as the model receives it. MCP images that are attached
 * as native image parts count toward the image limit instead of the text
 * limit.
 */
export class OutputBudget {
  private readonly emissions: JsonValue[] = [];
  private emissionBytes = 0;
  private imageBytes = 0;
  private images = 0;
  // Guest code can catch the overflow thrown from console.log; the
  // execution must still fail.
  private overflow: SerializationError | undefined;

  constructor(private readonly limits: OutputLimits) {}

  append(value: unknown): void {
    if (this.overflow) throw this.overflow;
    try {
      this.appendWithinLimits(value);
    } catch (error) {
      if (error instanceof SerializationError) this.overflow = error;
      throw error;
    }
  }

  result(): JsonValue {
    if (this.overflow) throw this.overflow;
    if (this.emissions.length === 0) return null;
    if (this.emissions.length === 1) return this.emissions[0] ?? null;
    return this.emissions;
  }

  private appendWithinLimits(value: unknown): void {
    assertJsonValue(value);
    const size = measureSandboxOutput(value, this.images);
    const count = this.emissions.length + 1;
    const emissionBytes = this.emissionBytes + size.textBytes;
    // Several emissions are sent as one JSON array: brackets plus commas.
    const textBytes = count === 1 ? emissionBytes : emissionBytes + count + 1;
    const imageBytes = this.imageBytes + size.imageBytes;
    const images = this.images + size.images;
    assertWithinLimits(this.limits, { textBytes, imageBytes, images }, count);
    this.emissions.push(value);
    this.emissionBytes = emissionBytes;
    this.imageBytes = imageBytes;
    this.images = images;
  }
}

/** Enforces the output limits on a complete, normalized execution result. */
export function assertOutputWithinLimits(
  value: JsonValue,
  limits: OutputLimits,
): void {
  assertWithinLimits(limits, measureSandboxOutput(value), undefined);
}

function assertWithinLimits(
  limits: OutputLimits,
  size: { textBytes: number; imageBytes: number; images: number },
  emissions: number | undefined,
): void {
  const source =
    emissions === undefined
      ? ''
      : ` in ${emissions} console/return emission${emissions === 1 ? '' : 's'}`;
  if (size.textBytes > limits.maximumOutputBytes)
    throw new SerializationError(
      `Output exceeds ${limits.maximumOutputBytes} bytes: this execution produced at least ${size.textBytes} bytes of console and returned text${source} (attached images excluded). All of its output was discarded; nothing is truncated automatically. Return only the fields, counts or slices you need (e.g. JSON.stringify(value).slice(0, 20000)), log less, or keep large data on globalThis and read it in parts.`,
    );
  if (size.imageBytes > limits.maximumImageBytes)
    throw new SerializationError(
      `Attached images exceed ${limits.maximumImageBytes} bytes: this execution returned at least ${size.imageBytes} bytes of base64 in ${size.images} image${size.images === 1 ? '' : 's'}. All of its output was discarded. Return fewer or smaller images, such as one JPEG screenshot per execution.`,
    );
}
