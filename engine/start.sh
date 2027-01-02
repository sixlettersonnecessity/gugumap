#!/bin/sh
cd "$(dirname "$0")"
exec node server.js --port 8765 --engine 140
