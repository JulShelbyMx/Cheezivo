// Phrase tables: English source text → translation. Used by tr() in utils/lang.js.
// English is the source language (no table needed). Missing phrases fall back to English.
import FR from './fr.js';
import ES from './es.js';
import DE from './de.js';
import IT from './it.js';
import PT from './pt.js';

export const PHRASES = { FR, ES, DE, IT, PT };
