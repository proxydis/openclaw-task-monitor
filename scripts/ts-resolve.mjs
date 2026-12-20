/**
 * Crochet de résolution pour les vérifications hors serveur : les modules de `lib/` s'importent
 * entre eux sans extension (`./ci-local`), comme le veut Next ; Node, qui exécute le TypeScript en
 * retirant les types, exige l'extension. Ce crochet ajoute `.ts` à un import relatif sans extension
 * quand le fichier existe. Utilisé par `scripts/verif-coherence.mts` :
 * `register('./ts-resolve.mjs', import.meta.url)` puis `await import('../lib/graph.ts')`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(spec, ctx, next) {
  if ((spec.startsWith('./') || spec.startsWith('../')) && !path.extname(spec) && ctx.parentURL?.startsWith('file:')) {
    const base = path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), spec);
    if (fs.existsSync(`${base}.ts`)) return next(pathToFileURL(`${base}.ts`).href, ctx);
  }
  return next(spec, ctx);
}
