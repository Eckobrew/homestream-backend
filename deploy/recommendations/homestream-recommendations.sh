#!/bin/sh
set -e
umask 027
set -a
. /opt/native/homestream-backend.env
set +a
cd /app
exec /usr/local/bin/node dist/recommendation-worker.js
