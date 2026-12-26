import { configV20Schema } from './v20';
import { preservingSchema } from './validation';
export const configV20 = {
  version: 20,
  schema: preservingSchema((value) => configV20Schema.parse(value)),
};
