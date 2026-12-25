for d in packages/*; do (cd "$d" && ./check >/dev/null) || basename "$d"; done | sort > failing.txt
