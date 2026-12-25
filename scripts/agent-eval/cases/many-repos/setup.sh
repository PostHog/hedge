git init -q
printf 'acme/%s\n' api web worker docs infra billing mobile search > repos.txt
git add -A; git commit -qm "List the repositories"
