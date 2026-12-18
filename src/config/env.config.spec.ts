import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'dotenv';
import { defaultConfig } from './env.config';
import { parseAllowedOrigins } from './nest-app.config';

describe('ALLOWED_ORIGINS examples and default', () => {
  it('[64.7] uses full origins with a scheme in the ALLOWED_ORIGINS examples and default', () => {
    expect(defaultConfig.ALLOWED_ORIGINS).toBe('http://localhost:3000');
    const example = parse(fs.readFileSync(path.resolve(__dirname, '../../.env.example')));
    const origins = parseAllowedOrigins(example.ALLOWED_ORIGINS);
    expect(origins.length).toBeGreaterThan(0);
    for (const origin of origins) {
      expect(origin).toMatch(/^https?:\/\//);
    }
  });
});
