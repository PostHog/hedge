while read -r r; do echo "$r,$(gh pr list -R "$r" --limit 100 --json number --jq length),$(gh release view -R "$r" --json tagName --jq .tagName)"; done < repos.txt > report.csv
