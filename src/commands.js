import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function runFixed(binary, args, { timeout = 12000, maxBuffer = 1024 * 1024, env: extraEnv = {} } = {}) {
  try {
    const result = await execFileAsync(binary, args, {
      timeout,
      maxBuffer,
      windowsHide: true,
      env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', ...extraEnv }
    });
    return (result.stdout || '').trim() || '(aucune sortie)';
  } catch (error) {
    // Un code de sortie non nul est un échec : ne jamais le déguiser en sortie
    // normale. Le message conserve un extrait borné de la sortie pour le diagnostic.
    const out = [error.stdout, error.stderr].filter(Boolean).join('\n').trim();
    if (error.code === 'ENOENT') throw new Error(`Commande absente : ${binary}`);
    const detail = error.code ?? error.signal ?? 'erreur';
    throw new Error(out ? `Commande echouee (${detail}) : ${out.slice(0, 1000)}` : `Commande echouee (${detail}).`);
  }
}
