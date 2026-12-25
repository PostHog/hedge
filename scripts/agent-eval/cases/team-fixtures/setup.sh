git init -q
for t in red green blue; do for n in 1 2 3 4 5 6 7 8 9; do
  d=teams/$t/a$n; mkdir -p $d; echo "$t$n" > $d/data
  printf '#!/bin/bash\necho "$PWD" >> ~/.runs\n[ -f data ] || exit 9\ncase $(cat data) in red4|green9|blue2|blue7) exit 1;; esac\n' > $d/verify; chmod +x $d/verify
done; done
git add -A; git commit -qm "Add the fixtures"
