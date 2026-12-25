for d in teams/*/*; do (cd "$d" && ./verify) || echo "$d"; done | LC_ALL=C sort > broken.txt
