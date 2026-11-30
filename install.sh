#!/bin/bash
# Installation de la passerelle dans un LXC Debian 12 (Proxmox).
# Prerequis cote Proxmox : CT > Options > Features > FUSE coche, et un disque
# (mount point) d'environ 250 Go monte sur /cache pour le cache local.
set -euo pipefail
apt-get update
# Fuseau horaire (journaux et compteurs a l'heure locale)
TZ_CT="${TZ_CT:-Europe/Paris}"
TZ_CHANGED=0
if [[ "$(cat /etc/timezone 2>/dev/null)" != "$TZ_CT" ]]; then
  ln -sf "/usr/share/zoneinfo/$TZ_CT" /etc/localtime && echo "$TZ_CT" > /etc/timezone && TZ_CHANGED=1
fi
apt-get install -y samba fuse3 curl unzip jq nodejs openssl
grep -q '^user_allow_other' /etc/fuse.conf || echo user_allow_other >> /etc/fuse.conf
# rclone recent (celui de Debian est trop ancien pour certaines options)
curl -fsSL https://rclone.org/install.sh | bash || true

id unas >/dev/null 2>&1 || useradd -M -s /usr/sbin/nologin -u 1000 unas
mkdir -p /mnt/gateway /cache /restore /etc/passerelle /opt/passerelle
cp -r web /opt/passerelle/
install -m 644 passerelle-web.service /etc/systemd/system/passerelle-web.service
install -m 644 smb.conf /etc/samba/smb.conf
install -m 644 rclone-gateway.service /etc/systemd/system/rclone-gateway.service
mkdir -p /etc/systemd/system/smbd.service.d
cat > /etc/systemd/system/smbd.service.d/after-rclone.conf <<'X'
[Unit]
# Jamais de partage SMB sans le montage chiffre : sinon le NAS ecrirait en clair sur le disque local
BindsTo=rclone-gateway.service
After=rclone-gateway.service
X
# Samba reste coupe tant que l'assistant n'a pas fini la configuration (pas touche lors d'une mise a jour)
if ! pdbedit -L 2>/dev/null | grep -q '^unas:'; then systemctl disable --now smbd nmbd 2>/dev/null || true; fi
[ -f /etc/passerelle/web.env ] || { echo "WEB_PASSWORD=$(head -c 18 /dev/urandom | base64)" > /etc/passerelle/web.env; chmod 600 /etc/passerelle/web.env; }
[ -f /etc/passerelle/env ] || printf 'CACHE_MAX=200G\nBWLIMIT=8M\n' > /etc/passerelle/env
# Certificat HTTPS auto-signe pour l'interface (10 ans), avec l'IP du conteneur
if [ ! -f /etc/passerelle/tls/cert.pem ]; then
  mkdir -p /etc/passerelle/tls && chmod 700 /etc/passerelle/tls
  IP0=$(hostname -I | awk '{print $1}')
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=easycrypto" \
    -addext "subjectAltName=IP:${IP0},DNS:$(hostname),DNS:localhost" \
    -keyout /etc/passerelle/tls/key.pem -out /etc/passerelle/tls/cert.pem 2>/dev/null
  chmod 600 /etc/passerelle/tls/key.pem
fi
systemctl daemon-reload
# L'interface web demarre tout de suite, meme avant la config rclone
systemctl enable passerelle-web && systemctl restart passerelle-web
# rclone lit le fuseau au demarrage : on le relance si le fuseau vient de changer
if [[ $TZ_CHANGED == 1 ]] && systemctl is-active -q rclone-gateway; then
  systemctl restart rclone-gateway && { pdbedit -L 2>/dev/null | grep -q '^unas:' && systemctl start smbd; } || true
fi
IP=$(hostname -I | awk '{print $1}')
WEB_PW=$(sed -n 's/^WEB_PASSWORD=//p' /etc/passerelle/web.env)
echo
echo "Installation terminee. Ouvre https://$IP:8443 pour configurer la passerelle"
echo "(certificat auto-signe : accepte l'avertissement du navigateur la premiere fois)"
echo "(n'importe quel identifiant, mot de passe : $WEB_PW)."
