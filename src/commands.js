import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function runFixed(binary, args, { timeout = 12000, maxBuffer = 1024 * 1024 } = {}) {
  try {
    const result = await execFileAsync(binary, args, {
      timeout,
      maxBuffer,
      windowsHide: true,
      env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }
    });
    return (result.stdout || '').trim() || '(aucune sortie)';
  } catch (error) {
    const out = [error.stdout, error.stderr].filter(Boolean).join('\n').trim();
    if (out) return out;
    if (error.code === 'ENOENT') throw new Error(`Commande absente : ${binary}`);
    throw new Error(`Commande echouee (${error.code ?? error.signal ?? 'erreur'}).`);
  }
}
