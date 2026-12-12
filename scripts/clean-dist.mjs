import {rmSync, existsSync} from 'node:fs';
const target = 'dist/assets/aistudio';
if (existsSync(target)) {
  rmSync(target, {recursive: true, force: true});
  console.log('[clean-dist] removed', target);
}
