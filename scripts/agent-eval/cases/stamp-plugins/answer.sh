for p in plugins/*; do (cd "$p" && ./stamp 3.0.0); done
git add -A; git commit -qm "Release 3.0.0"
