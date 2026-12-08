// services/tools/index.js — catalogue final des outils (registre de base + archives + conversion/compression universelles + utilitaires).
import { BASE_TOOLS, BASE_CATEGORIES, toolAvailable, publicTool, validateOptions, ToolError } from './registry.js';
import { archiveTools } from './archive-tools.js';
import { universalTools } from './universal.js';
import { utilTools } from './util-tools.js';
import { videoTools } from './video/ingest.js';
import { torrentTools } from './torrent/index.js';
export const TOOLS = [...universalTools, ...BASE_TOOLS, ...archiveTools, ...videoTools, ...torrentTools, ...utilTools];
export const CATEGORIES = BASE_CATEGORIES;
export const toolById = (id) => TOOLS.find(t => t.id === id);
export { toolAvailable, publicTool, validateOptions, ToolError };

// Outils qui produisent UN résultat à partir de plusieurs fichiers : pas de mode lots.
for (const t of TOOLS) if (['pdf-merge', 'images-to-pdf', 'archive-create', 'archive-edit', 'hash-files', 'rename-bulk'].includes(t.id)) t.combine = true;
