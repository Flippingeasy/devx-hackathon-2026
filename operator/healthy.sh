#!/bin/sh
# Healthy while rounds keep ending: the last one within MAX_AGE_MIN minutes
# (default 30; keep it well above EVERY).
[ -n "$(find "${HEARTBEAT:-/tmp/heartbeat}" -mmin "-${MAX_AGE_MIN:-30}" 2>/dev/null)" ]
