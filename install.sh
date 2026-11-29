#!/bin/bash
# Installation de la passerelle dans un LXC Debian 12 (Proxmox).
# Prerequis cote Proxmox : CT > Options > Features > FUSE coche, et un disque
# (mount point) d'environ 250 Go monte sur /cache pour le cache local.
set -euo pipefail
apt-get update
apt-get install -y samba fuse3 curl unzip jq nodejs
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
Requires=rclone-gateway.service
After=rclone-gateway.service
X
[ -f /etc/passerelle/web.env ] || { echo "WEB_PASSWORD=$(head -c 18 /dev/urandom | base64)" > /etc/passerelle/web.env; chmod 600 /etc/passerelle/web.env; }
[ -f /etc/passerelle/env ] || printf 'CACHE_MAX=200G\nBWLIMIT=8M\n' > /etc/passerelle/env
systemctl daemon-reload
# L'interface web demarre tout de suite, meme avant la config rclone
systemctl enable --now passerelle-web
echo
echo "Reste a faire :"
echo " 1. copier ton rclone.conf dans /etc/passerelle/rclone.conf (chmod 600)"
echo " 2. smbpasswd -a unas"
echo " 3. systemctl enable --now rclone-gateway smbd"
echo " 4. interface sur http://<ip-du-lxc>:8080, mot de passe dans /etc/passerelle/web.env"
