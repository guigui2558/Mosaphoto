#!/bin/sh
# Change le numéro de version des CSS/JS dans les pages (à lancer avant chaque mise en ligne) :
# le navigateur charge alors forcément des fichiers de la même version que la page.
V=$(date +%Y%m%d%H%M)
sed -i -E "s#(css/style\.css|js/[a-z-]+\.js)\?v=[0-9]+#\1?v=$V#g" index.html denoise.html
echo "version $V"
