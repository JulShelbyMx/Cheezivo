# 🧀 Cheezivo

**A Discord bot, a web toolkit and a remote storage ecosystem.**

*Un bot Discord, une suite d'outils web et un écosystème de stockage distant.*

**Version 1.13.0**

---

## 🚀 Overview / Présentation

Cheezivo is a modular ecosystem built with Node.js, combining three independent components.

Cheezivo est un écosystème modulaire développé avec Node.js, composé de trois éléments indépendants.

| Component / Composant | Description |
|---|---|
| 🤖 **Discord Bot** | Moderation, automation, community, music and media tools. / Modération, automatisation, communauté et multimédia. |
| 🛠️ **Cheezivo Tools** | 33 web tools for files, PDF, images, archives, audio and video. / 33 outils web pour les fichiers et les médias. |
| 💾 **Storage Agent** | Remote storage and file management. / Stockage distant et gestion des fichiers. |

## ✨ Features / Fonctionnalités

- **Discord:** moderation, anti-raid, tickets, giveaways, levels, reminders and more.
- **Tools:** PDF and document conversion, image processing, archives, media conversion, downloads and file transfers.
- **Infrastructure:** independent services, authenticated storage agent and secure web sessions.

## 🧰 Tech Stack

- Node.js 22+ · Discord.js 14
- MongoDB · Mongoose
- FFmpeg · FFprobe · yt-dlp
- LibreOffice · ImageMagick · qpdf
- Docker

## 📦 Installation / Setup

The following instructions install the Discord bot only.
Ces instructions concernent uniquement le bot Discord.

```bash
git clone https://github.com/JulShelbyMx/Cheezivo.git
cd Cheezivo
npm ci
cp .env.example .env
```

Configure your `.env` file, then run:

Configure ton fichier `.env`, puis exécute :

```bash
npm run deploy
npm start
```

See `.env.example` for the available configuration options.

## 📁 Project Structure / Structure

```text
src/
  commands/       # Discord commands
  events/         # Discord events
  handlers/       # Feature handlers
  models/         # Database models
  locales/        # Translations

services/
  tools/          # Web application
  asus-agent/     # Remote storage agent
  common/         # Shared modules
```

## 🔐 Security / Sécurité

- Never commit `.env` files or API secrets.
- Keep storage services private and authenticated.
- Use HTTPS and restrict access to sensitive services.

- Ne publie jamais tes fichiers `.env` ou tes secrets.
- Protège les services de stockage et limite les accès.
- Utilise HTTPS.

## 📄 License / Licence

No license has been specified yet.
Aucune licence n'a encore été définie.

---

**Cheezivo — One ecosystem, multiple possibilities.** 🧀
