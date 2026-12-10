import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import YAML from 'yaml';
import type { AppCfg } from '../core/config-types.js';
export type { AppCfg, DataCfg } from '../core/config-types.js';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export function loadConfig(file = path.join(ROOT, 'config.yaml')): AppCfg {
  return YAML.parse(readFileSync(file, 'utf8')) as AppCfg;
}
