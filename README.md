# Easycrypto : passerelle de chiffrement UNAS -> Google Drive (prototype LXC)

Le NAS ecrit sur le partage SMB `\\<ip-du-lxc>\backup`. Chaque fichier passe par un
cache local borne, est chiffre par rclone crypt (XSalsa20-Poly1305, noms chiffres)
puis envoye sur Google Drive. Drive ne voit jamais rien en clair.

## Installation en une ligne (sur l'hote Proxmox)
Lance en root sur l'hote Proxmox VE. Le script cree un LXC Debian 12 avec le prochain ID libre,
FUSE active et un disque de cache de 250 Go, puis installe Easycrypto dedans.
```
export GH_TOKEN=<jeton GitHub en lecture seule sur ce depot>
bash -c "$(curl -fsSL -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github.raw" https://api.github.com/repos/Anthanaab/Easycrypto/contents/proxmox/easycrypto-lxc.sh)"
```
Le jeton n'est necessaire que tant que le depot est prive. Chaque question a une valeur par defaut
(Entree pour l'accepter) ; les variables `CACHE_SIZE`, `ROOT_STORAGE`, `IP`, etc. permettent un mode non interactif.

## Installation manuelle

### Cote Proxmox
- LXC Debian 12, non privilegie, 2 vCPU, 2 Go de RAM.
- Options > Features : cocher **FUSE**.
- Ajouter un mount point d'environ 250 Go sur `/cache` (le cache des envois).

### Dans le LXC
1. Recuperer le depot puis lancer l'installation :
   ```
   apt-get install -y git
   git clone https://github.com/Anthanaab/Easycrypto.git
   cd Easycrypto && bash install.sh
   ```
   (depot prive : identifiant GitHub + jeton d'acces personnel comme mot de passe)
2. `rclone config` (ou sur ton poste, puis copier le fichier) :
   - remote `gdrive` de type drive, idealement avec ton propre client ID Google ;
   - remote `secret` de type crypt sur `gdrive:unas-backup`, noms chiffres, deux mots de passe forts.
   - **Garde ces deux mots de passe hors du LXC** (gestionnaire + papier) : sans eux, rien n'est restaurable.
3. `/etc/passerelle/rclone.conf` en chmod 600, puis `smbpasswd -a unas`.
4. `systemctl enable --now rclone-gateway smbd passerelle-web`.
5. Sur l'UNAS : job de backup vers un serveur SMB, partage `backup`, utilisateur `unas`.

## Suivi et restauration
- Envois en attente : `curl -s -X POST 127.0.0.1:5572/vfs/stats | jq .diskCache`
- Restaurer : `rclone copy secret:<dossier> /destination` depuis n'importe quelle machine qui a le rclone.conf.

## Interface web
`http://<ip-du-lxc>:8080` (mot de passe dans `/etc/passerelle/web.env`). A garder sur le reseau local.
- Quota Drive du jour (750 Go), cache local, espace Drive.
- Ressources : CPU de rclone (chiffrement + envoi), de Samba (reception) et total, RAM, disque du cache, debit entrant et sortant.
- Envois en cours, avec les noms en clair.
- Restauration : parcourir le Drive dechiffre et restaurer un fichier ou un dossier vers `/restore`.
- Journal de rclone.

![Apercu de l'interface](docs/apercu-interface.png)
