import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Writes a temporary .apsorc and points process.cwd() at its directory, so a
 * test never changes the template's own .apsorc.
 */
export function useTempApsorc(content: Record<string, unknown>) {
  let dir: string | undefined;
  let spy: jest.SpyInstance | undefined;
  return {
    install() {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apsorc-e2e-'));
      fs.writeFileSync(path.join(dir, '.apsorc'), JSON.stringify(content));
      spy = jest.spyOn(process, 'cwd').mockReturnValue(dir);
    },
    remove() {
      spy?.mockRestore();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
