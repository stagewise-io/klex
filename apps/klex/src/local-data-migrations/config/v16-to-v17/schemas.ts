import { configV17Schema } from './v17';
import { preservingSchema } from './validation';
export const configV17 = {
  version: 17,
  schema: preservingSchema((value) => configV17Schema.parse(value)),
};
