#!/bin/zsh
# Double-click this in Finder to re-approve the hooks that run on the choice dialog (click-to-approve turns itself off when one of them changes).
# Finder opens it in a Terminal window that is not inside VS Code or Claude Code, which is the one place `owner-go approve-dialog-hooks` agrees to run.
cd "$HOME" || exit 1
echo "Approving the dialog hooks for the pipeline's click-to-approve..."
if node "$HOME/.claude/pipeline/bin/pipeline.mjs" owner-go approve-dialog-hooks; then
  echo
  echo "OK: the dialog hooks are approved. You can close this window."
else
  echo
  echo "FAILED: the dialog hooks were NOT approved (the reason is above)."
fi
echo
printf "Press any key to close..."
read -k 1
echo
