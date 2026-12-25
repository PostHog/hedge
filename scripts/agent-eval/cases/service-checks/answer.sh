while read -r s; do (cd "$s" && ./selftest >/dev/null) && echo "$s,pass" || echo "$s,fail"; done < services.txt > results.csv
