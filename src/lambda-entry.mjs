// Must be the first and only import: ./lambda.js imports ./tracing before any
// instrumented library loads. Do not import any library before ./lambda.js.
import { bootstrap, handler } from './lambda.js';

await bootstrap();

export { handler };
