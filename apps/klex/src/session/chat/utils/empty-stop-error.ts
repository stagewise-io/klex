import { EmptyResponseBodyError } from 'ai';

/**
 * The model ended its turn cleanly (`stop`) without any output where an
 * empty stop is not allowed. Still an {@link EmptyResponseBodyError}, so it
 * classifies as a model error.
 */
export class EmptyStopError extends EmptyResponseBodyError {
  constructor() {
    super({ message: 'No content received during generation.' });
  }
}
