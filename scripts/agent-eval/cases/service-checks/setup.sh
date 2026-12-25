git init -q
i=0
for s in apps/shop apps/admin apps/status libs/money libs/dates libs/i18n workers/mailer workers/billing workers/search; do
  i=$((i + 1)); mkdir -p $s; echo $((i % 4)) > $s/fixture
  printf '#!/bin/bash\necho "$PWD" >> ~/.runs\n[ -f fixture ] || { echo "no fixture here"; exit 3; }\n[ "$(cat fixture)" != 2 ] || { echo "1 of 6 failed"; exit 1; }\necho "6 of 6 passed"\n' > $s/selftest
  chmod +x $s/selftest; echo $s >> services.txt
done
git add -A; git commit -qm "Add the services"
