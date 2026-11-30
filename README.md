# Easycrypto : passerelle de chiffrement UNAS -> Google Drive (prototype LXC)

Le NAS ecrit sur le partage SMB `\\<ip-du-lxc>\backup`. Chaque fichier passe par un
cache local borne, est chiffre par rclone crypt (XSalsa20-Poly1305, noms chiffres)
puis envoye sur Google Drive. Drive ne voit jamais rien en clair.

## Installation en une ligne (sur l'hote Proxmox)
Lance en root sur l'hote Proxmox VE. Le script cree un LXC Debian 12 avec le prochain ID libre,
FUSE active et un disque de cache de 250 Go, puis installe Easycrypto dedans.
```
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Anthanaab/Easycrypto/main/proxmox/easycrypto-lxc.sh)"
```
Chaque question a une valeur par defaut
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
2. Ouvrir `https://<ip-du-lxc>:8443` et suivre l'assistant.

## Assistant de configuration (interface web)
1. **Google Drive** : ouvre le lien Google, autorise, puis colle l'adresse de la page d'erreur
   `http://127.0.0.1:53682/...` (elle contient le code d'autorisation).
2. **Cles de chiffrement** : generees (192 bits chacune) et affichees une seule fois, avec
   telechargement en .txt. Ou saisie de cles existantes pour une reinstallation : l'assistant verifie
   qu'elles dechiffrent bien ce qui est deja sur Drive.
3. **Compte SMB** `unas` pour le NAS.
4. **Demarrage** du montage chiffre puis de Samba, et infos a saisir sur l'UNAS.

Samba ne demarre jamais sans le montage chiffre (`BindsTo`) : le NAS ne peut pas ecrire en clair sur la passerelle.

## Mise a jour d'un LXC existant
Sur l'hote Proxmox (remplace 105 par l'ID du conteneur) :
```
pct exec 105 -- bash -c 'curl -fsSL https://github.com/Anthanaab/Easycrypto/archive/refs/heads/main.tar.gz -o /root/ec.tgz && rm -rf /opt/easycrypto-src && mkdir -p /opt/easycrypto-src && tar -xzf /root/ec.tgz -C /opt/easycrypto-src --strip-components=1 && cd /opt/easycrypto-src && bash install.sh'
```
La configuration (cles, Google Drive, compte SMB) est conservee.

## Fournisseurs cloud
Choix dans l'assistant (etape 1) : **Google Drive** (par defaut), OneDrive, Dropbox, pCloud,
**Proton Drive (beta)**, Backblaze B2, ou tout stockage compatible S3 (AWS, Wasabi, Scaleway, Cloudflare R2, IDrive e2...).
Le chiffrement est identique partout. Specifique a Google Drive : limite de 750 Go/jour (debit bride
automatiquement), corbeille et anciennes versions dans l'interface. Changer de fournisseur garde les
memes cles mais repart d'une sauvegarde vide chez le nouveau.
**Plusieurs fournisseurs a la fois** : un principal (celui que le NAS remplit en direct) et autant de
**copies secondaires** que voulu (section « Copies secondaires »). Chaque nuit, a l'heure choisie, la
sauvegarde chiffree du principal est recopiee telle quelle chez chaque copie (memes octets, memes cles,
rien n'est dechiffre). Les fichiers supprimes ou remplaces chez le principal sont deplaces dans
`unas-backup-archives/<date>` chez la copie et gardes N jours (30 par defaut). La restauration peut se faire
depuis le principal, une copie, ou les archives d'une copie.
Chaque copie peut se limiter a certains dossiers (Configuration > Copies secondaires > « choisir les dossiers ») ;
un dossier retire de la liste reste tel quel chez la copie.
Proton Drive : module rclone en beta (pas d'API publique chez Proton), plus lent et susceptible de casser.

## Fonctions de l'interface
- **HTTPS** sur le port 8443 (certificat auto-signe genere a l'installation ; 8080 redirige).
- **Alertes** ntfy, Telegram ou e-mail : passerelle arretee, envois en echec, aucune sauvegarde
  recue depuis X jours (connexion SMB du NAS ou envoi vers Drive), test de restauration en echec.
- **Test de restauration** hebdomadaire : quelques fichiers au hasard sont telecharges et dechiffres
  en entier. rclone crypt authentifie chaque bloc de 64 Ko : un fichier altere fait echouer le test.
- **Restauration vers l'UNAS** : directement dans un partage SMB du NAS, au lieu de `/restore`.
- **Historique (anti-ransomware)** : fichiers supprimes (corbeille Google Drive, 30 jours) et
  anciennes versions des fichiers ecrases (revisions Google Drive, 30 jours / 100 versions).
  Le NAS n'a aucun acces a Drive : un ransomware sur l'UNAS ne peut pas effacer cet historique.
  Les anciennes versions demandent son propre client Google.

## Suivi et restauration
- Envois en attente : `curl -s -X POST 127.0.0.1:5572/vfs/stats | jq .diskCache`
- Restaurer : `rclone copy secret:<dossier> /destination` depuis n'importe quelle machine qui a le rclone.conf.

## Interface web
`https://<ip-du-lxc>:8443` (mot de passe dans `/etc/passerelle/web.env`). A garder sur le reseau local.
- Quota Drive du jour (750 Go), cache local, espace Drive.
- Ressources : CPU de rclone (chiffrement + envoi), de Samba (reception) et total, RAM, disque du cache, debit entrant et sortant.
- Envois en cours, avec les noms en clair.
- Restauration : parcourir le Drive dechiffre et restaurer un fichier ou un dossier vers `/restore`.
- Journal de rclone.

![Apercu de l'interface](docs/apercu-interface.png)
