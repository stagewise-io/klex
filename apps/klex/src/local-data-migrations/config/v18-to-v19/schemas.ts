import { configV19Schema } from './v19';
import { preservingSchema } from './validation';
export const configV19 = {
  version: 19,
  schema: preservingSchema((value) => configV19Schema.parse(value)),
};
