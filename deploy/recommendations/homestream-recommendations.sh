#!/bin/sh
set -e
. /opt/native/homestream-backend.env
cd /app
exec /usr/local/bin/node dist/recommendation-worker.js
