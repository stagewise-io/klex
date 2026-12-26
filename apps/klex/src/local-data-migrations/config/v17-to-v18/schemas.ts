import { configV18Schema } from './v18';
import { preservingSchema } from './validation';
export const configV18 = {
  version: 18,
  schema: preservingSchema((value) => configV18Schema.parse(value)),
};
