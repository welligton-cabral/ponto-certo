// Fixture de verificação: compila com node.json para garantir que a config é válida.
import { readFileSync } from 'node:fs';

export const readText = (path: string): string => readFileSync(path, 'utf8');
