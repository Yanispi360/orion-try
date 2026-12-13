# ytmp4

Petite interface web **locale** pour télécharger une vidéo YouTube en MP4 (ou en MP3)
via [`yt-dlp`](https://github.com/yt-dlp/yt-dlp).

Serveur Node sans aucune dépendance npm : un fichier `server.js` + 3 fichiers statiques.

## Prérequis

- **Node.js ≥ 18**
- **yt-dlp** → `pip install -U yt-dlp` (ou `brew install yt-dlp`)
- **ffmpeg** → nécessaire pour fusionner vidéo + audio en MP4 et pour le MP3
  (`brew install ffmpeg`, `apt install ffmpeg`, ou [ffmpeg.org](https://ffmpeg.org/download.html))

## Lancer

```bash
node server.js
```

Puis ouvre http://127.0.0.1:8080

Variables d'environnement :

| Variable | Défaut      | Rôle                                   |
|----------|-------------|----------------------------------------|
| `PORT`   | `8080`      | port d'écoute                          |
| `HOST`   | `127.0.0.1` | interface d'écoute (local uniquement)  |
| `YTDLP`  | `yt-dlp`    | chemin du binaire yt-dlp               |

## Comment ça marche

1. Tu colles un lien → `POST /api/info` lance `yt-dlp --dump-single-json`
   et renvoie titre, chaîne, durée, miniature et résolutions disponibles.
2. Tu choisis MP4 + qualité (ou MP3) → `POST /api/jobs` démarre un
   téléchargement en arrière-plan.
3. La page interroge `GET /api/jobs/:id` toutes les 0,6 s pour la progression
   (pourcentage, vitesse, temps restant, étape de fusion/extraction).
4. Une fois terminé, `GET /api/jobs/:id/file` sert le fichier en pièce jointe.

Les fichiers atterrissent dans `downloads/<id-du-job>/` et sont supprimés
automatiquement au bout d'une heure, ou quand tu fermes le serveur, ou quand tu
cliques sur la croix d'un téléchargement.

## Garde-fous

- Seuls les domaines YouTube sont acceptés (`youtube.com`, `youtu.be`, …).
- L'URL est passée à yt-dlp en argument de processus, jamais via un shell.
- 3 téléchargements simultanés au maximum, écoute sur `127.0.0.1` par défaut.

## Usage

Outil personnel pensé pour tes propres vidéos, les contenus sous licence libre
ou ceux que tu as le droit de récupérer. Télécharger des vidéos tierces est
contraire aux conditions d'utilisation de YouTube — ne le mets pas en ligne comme
service public.
