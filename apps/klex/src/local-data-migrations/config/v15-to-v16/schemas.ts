import { configV16Schema } from './v16';
import { preservingSchema } from './validation';
export const configV16 = {
  version: 16,
  schema: preservingSchema((value) => configV16Schema.parse(value)),
};
