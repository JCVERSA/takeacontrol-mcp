import { execFile, spawn } from 'node:child_process';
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

// Execution bornee d'un script/commande du workspace dedie (opt-in
// MCP_WORKSPACE_EXEC=1, voir tools.js) : capture plafonnee par flux,
// delai dur avec SIGKILL, environnement minimal + surcharges de l'appelant.
// Retourne { code, signal, stdout, stderr, truncated, timedOut } sans jamais
// lever sur un code de sortie non nul (l'appelant formatte le resultat).
export function runConfined(binary, args, { cwd, timeoutMs = 30000, maxOutputBytes = 262144, env: extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', ...extraEnv }
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    function collect(chunk, chunks, current) {
      if (truncated) return current;
      const room = maxOutputBytes - current;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        truncated = true;
        child.kill('SIGKILL');
        return maxOutputBytes;
      }
      chunks.push(chunk);
      return current + chunk.length;
    }

    child.stdout.on('data', (chunk) => { stdoutBytes = collect(chunk, stdoutChunks, stdoutBytes); });
    child.stderr.on('data', (chunk) => { stderrBytes = collect(chunk, stderrChunks, stderrBytes); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error.code === 'ENOENT') reject(new Error(`Commande absente : ${binary}`));
      else reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
        timedOut
      });
    });
  });
}
