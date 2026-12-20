#!/bin/sh
sh -c "$SSH_ORIGINAL_COMMAND"
rc=$?
if [ -e /tmp/lab-lose-sessions ]; then tmux kill-server >/dev/null 2>&1; fi
exit $rc
