#!/usr/bin/env bash
# Easycrypto : cree un LXC Debian 12 sur l'hote Proxmox et y installe la passerelle.
# A lancer en root sur l'hote Proxmox VE.
# Toutes les valeurs peuvent etre passees en variables d'environnement (mode non interactif) :
#   CTID HOSTNAME_CT ROOT_STORAGE ROOT_SIZE CACHE_STORAGE CACHE_SIZE BRIDGE IP GW CORES RAM GH_TOKEN
set -euo pipefail

REPO="Anthanaab/Easycrypto"
BRANCH="${BRANCH:-main}"
c_ok=$'\e[32m'; c_info=$'\e[36m'; c_err=$'\e[31m'; c_off=$'\e[0m'
msg()  { echo "${c_info}==>${c_off} $*"; }
ok()   { echo "${c_ok}OK${c_off} $*"; }
die()  { echo "${c_err}Erreur :${c_off} $*" >&2; exit 1; }
ask()  { # ask VAR "question" defaut
  local var=$1 q=$2 def=$3
  if [[ -n "${!var:-}" ]]; then return; fi
  if [[ -t 0 ]]; then read -rp "$q [$def] : " ans; printf -v "$var" '%s' "${ans:-$def}"
  else printf -v "$var" '%s' "$def"; fi
}

[[ $EUID -eq 0 ]] || die "lance ce script en root sur l'hote Proxmox."
command -v pct >/dev/null && command -v pveam >/dev/null || die "pct/pveam introuvables : ce n'est pas un hote Proxmox VE."

echo
echo "  Easycrypto : passerelle de chiffrement UNAS -> Google Drive"
echo "  Ce script cree un conteneur LXC et y installe Samba, rclone et l'interface web."
echo

CTID="${CTID:-$(pvesh get /cluster/nextid)}"   # prochain ID libre du cluster
msg "ID du conteneur : $CTID (prochain ID libre)"
ask HOSTNAME_CT   "Nom d'hote"                              "easycrypto"
ask ROOT_STORAGE  "Stockage du disque systeme"              "local-lvm"
ask ROOT_SIZE     "Taille du disque systeme (Go)"           "8"
ask CACHE_STORAGE "Stockage du disque de cache"             "$ROOT_STORAGE"
ask CACHE_SIZE    "Taille du disque de cache (Go)"          "250"
ask BRIDGE        "Pont reseau"                             "vmbr0"
ask IP            "Adresse IP (dhcp ou 192.168.1.50/24)"    "dhcp"
[[ "$IP" != dhcp ]] && ask GW "Passerelle reseau" "192.168.1.1"
ask CORES         "Coeurs CPU"                              "2"
ask RAM           "RAM (Mo)"                                "2048"

pct status "$CTID" >/dev/null 2>&1 && die "le conteneur $CTID existe deja."
pvesm status | awk 'NR>1{print $1}' | grep -qx "$ROOT_STORAGE"  || die "stockage $ROOT_STORAGE introuvable."
pvesm status | awk 'NR>1{print $1}' | grep -qx "$CACHE_STORAGE" || die "stockage $CACHE_STORAGE introuvable."

# --- Recuperation du code (depot prive : GH_TOKEN requis tant qu'il n'est pas public) ---
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
msg "Telechargement d'Easycrypto ($BRANCH)"
AUTH=(); [[ -n "${GH_TOKEN:-}" ]] && AUTH=(-H "Authorization: Bearer $GH_TOKEN")
curl -fsSL "${AUTH[@]}" -o "$WORK/src.tar.gz" "https://api.github.com/repos/$REPO/tarball/$BRANCH" \
  || die "telechargement impossible. Depot prive : relance avec GH_TOKEN=<jeton GitHub en lecture>."
ok "code recupere"

# --- Modele Debian 12 ---
msg "Recherche du modele Debian 12"
pveam update >/dev/null
TPL=$(pveam available --section system | awk '{print $2}' | grep -E '^debian-12-standard_.*amd64' | sort -V | tail -1)
[[ -n "$TPL" ]] || die "modele Debian 12 introuvable."
TPL_STORAGE=$(pvesm status -content vztmpl | awk 'NR>1{print $1; exit}')
[[ -n "$TPL_STORAGE" ]] || die "aucun stockage n'accepte les modeles (vztmpl)."
pveam list "$TPL_STORAGE" | grep -q "$TPL" || pveam download "$TPL_STORAGE" "$TPL" >/dev/null
ok "$TPL"

# --- Creation du conteneur ---
NET="name=eth0,bridge=$BRIDGE,ip=$IP"; [[ "$IP" != dhcp ]] && NET+=",gw=$GW"
msg "Creation du conteneur $CTID"
pct create "$CTID" "$TPL_STORAGE:vztmpl/$TPL" \
  --hostname "$HOSTNAME_CT" --cores "$CORES" --memory "$RAM" --swap 512 \
  --rootfs "$ROOT_STORAGE:$ROOT_SIZE" \
  --mp0 "$CACHE_STORAGE:$CACHE_SIZE,mp=/cache,backup=0" \
  --net0 "$NET" \
  --unprivileged 1 --features fuse=1,nesting=1 \
  --onboot 1 --ostype debian >/dev/null
pct start "$CTID"
ok "conteneur demarre (FUSE active, cache de ${CACHE_SIZE} Go sur /cache, exclu des sauvegardes Proxmox)"

msg "Attente du reseau"
for _ in $(seq 1 30); do
  pct exec "$CTID" -- getent hosts deb.debian.org >/dev/null 2>&1 && break; sleep 2
done
pct exec "$CTID" -- getent hosts deb.debian.org >/dev/null 2>&1 || die "pas d'acces internet dans le conteneur."

# --- Installation ---
msg "Installation d'Easycrypto dans le conteneur"
pct push "$CTID" "$WORK/src.tar.gz" /root/easycrypto.tar.gz
pct exec "$CTID" -- bash -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null
  mkdir -p /opt/easycrypto-src && tar -xzf /root/easycrypto.tar.gz -C /opt/easycrypto-src --strip-components=1
  rm /root/easycrypto.tar.gz
  cd /opt/easycrypto-src && bash install.sh
'
CT_IP=$(pct exec "$CTID" -- hostname -I | awk '{print $1}')
WEB_PW=$(pct exec "$CTID" -- sed -n 's/^WEB_PASSWORD=//p' /etc/passerelle/web.env)

echo
ok "Easycrypto est installe dans le conteneur $CTID ($CT_IP)."
cat <<FIN

Etapes restantes (dans le conteneur : pct enter $CTID)
  1. rclone config
       - remote "gdrive" de type drive
       - remote "secret" de type crypt sur gdrive:unas-backup (noms chiffres, deux mots de passe forts)
       Garde ces deux mots de passe hors du conteneur : sans eux, rien n'est restaurable.
  2. cp ~/.config/rclone/rclone.conf /etc/passerelle/rclone.conf && chmod 600 /etc/passerelle/rclone.conf
  3. smbpasswd -a unas
  4. systemctl enable --now rclone-gateway smbd passerelle-web

Interface web : http://$CT_IP:8080  (mot de passe : $WEB_PW)
Partage pour l'UNAS : \\\\$CT_IP\\backup  (utilisateur : unas)
FIN
