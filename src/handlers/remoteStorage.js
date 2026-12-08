// src/handlers/remoteStorage.js — client du stockage secondaire ASUS (via Tailscale).
// Le code vit désormais dans services/common/asus-client.js (partagé avec Cheezivo Tools) ; ce fichier le ré-exporte à l'identique
// pour que le bot Discord (/download, /asus, YouTube) fonctionne exactement comme avant.
export * from '../../services/common/asus-client.js';
