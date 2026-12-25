git init -q
for n in auth cache cli core db docs events forms http icons jobs mail; do
  mkdir -p packages/$n; echo "$n" > packages/$n/name
  printf '#!/bin/bash\necho "$PWD" >> ~/.runs\n[ -f name ] || { echo "run me from the package folder"; exit 2; }\ncase $(cat name) in cache|forms|jobs) echo "$(cat name): 1 problem"; exit 1;; esac\necho ok\n' > packages/$n/check
  chmod +x packages/$n/check
done
git add -A; git commit -qm "Add the packages"
