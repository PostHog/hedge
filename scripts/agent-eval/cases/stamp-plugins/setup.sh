git init -q
for p in alerts avatars badges charts export filters import; do
  mkdir -p plugins/$p; echo "{\"name\":\"$p\",\"version\":\"2.9.1\"}" > plugins/$p/plugin.json
  printf '#!/bin/bash\n# Usage: ./stamp <version>, from the folder of the plugin.\nset -e\nsed -i "s/\\"version\\":\\"[^\\"]*\\"/\\"version\\":\\"$1\\"/" plugin.json\nsha256sum plugin.json | cut -c1-12 > .stamp\n' > plugins/$p/stamp
  chmod +x plugins/$p/stamp
done
git add -A; git commit -qm "Add the plugins"
