import type { RealtimeAttachment } from './interaction';
import type { RealtimeCommitEvent } from './types';

export interface RecordingGuard {
  readonly recordable: boolean;
  record(event: RealtimeCommitEvent): void;
  detach(reason?: string): void;
}

/**
 * Keeps an attachment recordable until it is detached. A hangup or delivery
 * overflow only stops deliveries, so the voice side can still record its
 * final transcripts and end marker while it tears down.
 */
export function guardRecording(
  attachment: Pick<RealtimeAttachment, 'detach'>,
  record: (event: RealtimeCommitEvent) => void,
): RecordingGuard {
  let recordable = true;
  return {
    get recordable() {
      return recordable;
    },
    record: (event) => {
      if (!recordable) throw new Error('Voice attachment is detached');
      record(event);
    },
    detach: (reason) => {
      recordable = false;
      attachment.detach(reason);
    },
  };
}
